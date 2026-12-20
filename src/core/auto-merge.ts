import { samePullRequestTarget } from './pr-routing.js';
import { githubWait, type githubBackoff } from '../providers/github-quota.js';
import type { Engine } from './engine.js';
import type { Store } from './store.js';
import { activityPrNumber, localRetryStatus, retryTime } from './task-activity.js';
import {
  AppError,
  isTicket,
  prRef,
  sameRevision,
  type AutoMergeMode,
  type Job,
  type ReviewGroup,
  type PullRequest,
  type ReviewSnapshot,
  type Task,
} from './types.js';

type MergeResult = {
  state: 'waiting' | 'uncertain' | 'merged';
  message: string;
  generation: number;
  head: string;
  checkedAt: number;
  commit?: string;
};

export function sessionAutoMerge(store: Store, id: string) {
  return store.setting<boolean>(`autoMerge.session:${id}`) === true;
}

export function autoMergeSettings(store: Store, group: ReviewGroup, task: Task) {
  const mode = store.setting<AutoMergeMode>(`autoMerge.mode:${task.id}`) ?? 'inherit';
  const result = store.setting<MergeResult>(`autoMerge.result:${task.id}`);
  return {
    mode,
    enabled: mode === 'inherit' ? sessionAutoMerge(store, group.id) : mode === 'on',
    result:
      result?.generation === task.generation && result.head === task.revision?.head
        ? result
        : undefined,
  };
}

export function githubActivityStatus(
  task: Task,
  settings: ReturnType<typeof autoMergeSettings>,
  backoff?: ReturnType<typeof githubBackoff>,
  job?: Job,
) {
  if (
    backoff &&
    job?.status !== 'running' &&
    (job?.status === 'queued' ||
      [
        'queued',
        'fixing',
        'reviewing',
        'awaiting_publication',
        'awaiting_checks',
        'awaiting_push',
        'awaiting_merge',
        'ready_for_review',
        'submitting',
      ].includes(task.state))
  ) {
    const local = localRetryStatus(task, job);
    if (local && local.until >= backoff.until) return;
    const time = retryTime(backoff.until);
    const number = activityPrNumber(task);
    if (backoff.kind === 'read') {
      const target = number ? `PR #${number} · GitHub` : 'GitHub';
      return `${target} ${backoff.status ? 'HTTP ' + backoff.status : 'offline'} · retry at ${time} UTC`;
    }
    return `Waiting for GitHub API quota until ${time} UTC${number ? ` · PR #${number}` : ''}`;
  }
  if (!reviewed(task) || task.ref.provider !== 'github') return;
  if (job?.kind === 'chat' && (job.status === 'queued' || job.status === 'running')) return;
  if (settings.result?.state === 'merged') return settings.result.message;
  if (settings.enabled && task.pr?.state === 'open')
    return settings.result?.message ?? 'Checking GitHub auto-merge';
}

export function setTaskMergeMode(
  store: Store,
  group: ReviewGroup,
  task: Task,
  mode: AutoMergeMode,
  effectKey?: string,
  onCommit?: () => void,
) {
  if (group.workspace?.provider !== 'github' || task.ref.provider !== 'github')
    throw new AppError('merge_unsupported', 'Auto-merge is available for GitHub sessions', 400);
  if (group.deletion || group.deletedAt)
    throw new AppError('session_deleting', 'This session is being deleted');
  return store.transaction(() => {
    store.setSetting(`autoMerge.mode:${task.id}`, mode);
    store.event(task.id, 'automerge.setting', { mode });
    onCommit?.();
    return store.recordEffect(effectKey, autoMergeSettings(store, group, task));
  });
}

function reviewed(task: Task) {
  return task.state === 'awaiting_merge' || task.state === 'complete';
}

function configuredGroup(store: Store, task: Task) {
  if (!task.groupId || task.ref.provider !== 'github' || isTicket(task)) return;
  const group = store.getGroup(task.groupId);
  if (
    group.workspace?.provider === 'github' &&
    !group.deletedAt &&
    !group.deletion &&
    autoMergeSettings(store, group, task).enabled
  )
    return group;
}

export function autoMergeRequested(store: Store, task: Task) {
  return !!configuredGroup(store, task);
}

export function autoMergeEnabled(store: Store, task: Task) {
  const group = configuredGroup(store, task);
  return !!group && group.daddyState !== 'paused' && group.daddyState !== 'archived';
}

export function pendingMerge(store: Store, task: Task) {
  if (!task.revision || task.ref.provider !== 'github') return;
  // An idle pause advances the run generation while the provider's answer can still be unknown.
  return store.db
    .prepare("SELECT id FROM operations WHERE task_id=? AND status='pending' AND id GLOB ?")
    .get(task.id, `auto-merge:${task.id}:*:${task.revision.head}:${task.revision.base}`)?.id as
    string | undefined;
}

function enabled(store: Store, task: Task) {
  return (
    reviewed(task) &&
    !task.deferredWorkerInstructions?.length &&
    !store.busy(task.id) &&
    autoMergeEnabled(store, task)
  );
}

function mergeTarget(task: Task) {
  if (task.ref.provider !== 'github' || isTicket(task) || !task.pr?.targetBranch) return;
  return JSON.stringify([
    task.ref.host.toLowerCase(),
    task.ref.repo.toLowerCase(),
    task.pr.targetBranch,
  ]);
}

// Give the first merge poll a chance to finish before spending a review turn
// on a base that is about to move. A slow or blocked merge must not stall work.
export function reviewMergeWait(store: Store, tasks: Task[]) {
  const targets = new Set<string>();
  const now = Date.now();
  for (const task of tasks) {
    if (
      task.state !== 'awaiting_merge' ||
      task.pr?.state !== 'open' ||
      task.pr.draft ||
      task.pr.mergeConflict ||
      !task.revision
    )
      continue;
    const target = mergeTarget(task);
    if (!target || !enabled(store, task)) continue;
    const result = store.setting<MergeResult>(`autoMerge.result:${task.id}`);
    if (
      result?.generation === task.generation &&
      result.head === task.revision.head &&
      result.state !== 'uncertain'
    )
      continue;
    // Saving a task or checking GitHub again must not extend the window.
    const transition = store.db
      .prepare(
        `SELECT at FROM events WHERE task_id=? AND type='task.state'
         AND json_extract(data,'$.state')='awaiting_merge'
         AND json_extract(data,'$.previousState')!='awaiting_merge'
         AND json_extract(data,'$.generation')=? AND json_extract(data,'$.head')=?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(task.id, task.generation, task.revision.head);
    const elapsed = now - Date.parse(String(transition?.at));
    if (elapsed >= 0 && elapsed < 30_000) targets.add(target);
  }
  return (job: Job) =>
    targets.size > 0 &&
    job.kind === 'review' &&
    !job.deferredResult &&
    targets.has(mergeTarget(store.getTask(job.taskId)) ?? '');
}

export async function pollAutoMerge(engine: Engine, stopping: () => boolean) {
  const { store } = engine;
  for (const candidate of store.tasks()) {
    if (stopping()) return;
    if (
      !reviewed(candidate) ||
      candidate.ref.provider !== 'github' ||
      (candidate.pr?.state !== 'open' &&
        !(candidate.state === 'awaiting_merge' && candidate.pr?.state === 'merged')) ||
      githubWait(store, candidate.ref)
    )
      continue;
    const last = store.setting<MergeResult>(`autoMerge.result:${candidate.id}`);
    if (
      candidate.state === 'awaiting_merge' &&
      !autoMergeRequested(store, candidate) &&
      last?.state !== 'uncertain' &&
      !pendingMerge(store, candidate)
    ) {
      try {
        await engine.reconcile(candidate.id);
      } catch {
        store.event(candidate.id, 'automerge.recheck_failed', { head: candidate.revision?.head });
      }
      continue;
    }
    if (
      !enabled(store, candidate) &&
      last?.state !== 'uncertain' &&
      !pendingMerge(store, candidate)
    )
      continue;
    if (
      last?.generation === candidate.generation &&
      last.head === candidate.revision?.head &&
      (last.state === 'merged' || Date.now() - last.checkedAt < 60_000)
    )
      continue;
    const recheck = await engine.lock(candidate.id, async () => {
      const task = store.getTask(candidate.id);
      if (stopping() || !reviewed(task) || !task.revision || !task.pr || store.busy(task.id))
        return;
      if (task.state === 'complete' && autoMergeRequested(store, task))
        engine.finishReviewedTask(task);
      const ref = prRef(task),
        revision = task.revision;
      const pending = pendingMerge(store, task);
      const key =
        pending ?? `auto-merge:${task.id}:${task.generation}:${revision.head}:${revision.base}`;
      const input = { ref, revision, target: task.pr.targetBranch };
      const record = (state: MergeResult['state'], message: string, commit?: string) => {
        const result = {
          state,
          message,
          commit,
          generation: task.generation,
          head: revision.head,
          checkedAt: Date.now(),
        };
        store.setSetting(`autoMerge.result:${task.id}`, result);
        if (last?.message !== message || last.state !== state)
          store.event(task.id, 'automerge.' + state, result);
      };
      const settleMerged = (pr: PullRequest, checkpoint: number, reason?: string) => {
        store.transaction(() => {
          if (checkpoint !== engine.broker.findingCheckpoint(task.id))
            reason ??= 'Published findings changed. Verify the merged result.';
          if (reason || pr.checks !== 'passing') {
            engine.waitOnMergedRevision(task, pr, reason);
            record('waiting', task.reason);
            return;
          }
          task.pr = pr;
          engine.finishReviewedTask(task, 'Merged on GitHub');
          if (task.state === 'complete') record('merged', 'Merged on GitHub', pr.mergeCommit);
          else record('waiting', task.reason);
        });
      };
      try {
        const provider = engine.provider(ref);
        const observed = await engine.broker.readReviewPR(task, provider);
        if (await engine.conflictingObservedMerge(task, observed)) return;
        const pr = (await engine.retireIncludedFix(task, observed)) ?? observed;
        const tracked = task.review && engine.broker.hasReviewObservation(task, task.review);
        const acceptMerge = async (merged: PullRequest) => {
          const confirmed = tracked
            ? (await engine.acceptObservedMerge(task, merged))
              ? {
                  pr: task.pr,
                  checkpoint: engine.broker.findingCheckpoint(task.id),
                  reason: undefined,
                }
              : undefined
            : await engine.recheckReviewedMerge(task, merged);
          if (!confirmed) return;
          if (!confirmed.pr)
            return record('waiting', confirmed.reason ?? 'GitHub has not confirmed the merge');
          const fresh = confirmed.pr;
          if (
            fresh.mergeCommit &&
            store.db.prepare('SELECT 1 FROM operations WHERE id=?').get(key)
          ) {
            const commit = fresh.mergeCommit;
            await engine.broker.outbox.perform(
              task.id,
              key,
              input,
              async () => commit,
              async () => ({ found: true, value: commit }),
            );
          }
          settleMerged(fresh, confirmed.checkpoint, confirmed.reason);
          return;
        };
        if (pr.state === 'merged') return await acceptMerge(pr);
        if (pending)
          return record('uncertain', 'Waiting for GitHub to confirm the previous merge request');
        // The last observation uses fresh GitHub state after the provider has prepared the
        // write. It goes through the same decision as the first observation.
        const observe = async (current: PullRequest, nativeReview?: ReviewSnapshot) => {
          const latest = store.getTask(task.id);
          if (
            stopping() ||
            !enabled(store, latest) ||
            latest.generation !== task.generation ||
            !sameRevision(latest.revision, revision)
          )
            return;
          if (await engine.conflictingObservedMerge(latest, current)) return;
          const action = engine.prAction(latest, current, { nativeReview });
          switch (action.kind) {
            case 'repair':
              await engine.applyRepair(latest, current, action);
              return;
            case 'read-native-review':
            case 'refresh':
            case 'merge':
              return action.kind;
            case 'confirm-merge':
              return record(
                'uncertain',
                'Waiting for GitHub to confirm the previous merge request',
              );
            case 'wait':
              return record('waiting', action.reason);
            case 'target-changed':
              return record('waiting', 'The PR is closed or its branches changed');
            case 'wait-mergeability':
              return record('waiting', 'GitHub is calculating mergeability');
            default:
              return record('waiting', 'Waiting for a completed review of this revision');
          }
        };
        const first = await observe(pr);
        if (first !== 'read-native-review') return first === 'refresh';
        if (!provider.prepareMerge)
          return record('waiting', 'Auto-merge is unavailable for this provider');
        const send = await provider.prepareMerge(ref);
        const checkpoint = engine.broker.findingCheckpoint(task.id);
        const fresh = await engine.broker.readReviewPR(task, provider);
        if (await engine.conflictingObservedMerge(task, fresh)) return;
        if (fresh.state === 'merged') return await acceptMerge(fresh);
        const review = await engine.broker.readCurrentReview(task, [], provider);
        const checked = tracked ? await engine.confirmOpenReviewSources(task, fresh) : fresh;
        if (!checked) return;
        const final = await observe(checked, review);
        if (final !== 'merge') return final === 'refresh';
        if (!(await engine.confirmReviewCompletion(task, fresh, review))) return;
        if (!(await engine.completedReviewFindingsCurrent(task)))
          return record('waiting', 'Published findings changed. Retry review before merging.');
        const confirmed = await engine.broker.readReviewPR(task, provider);
        if (await engine.conflictingObservedMerge(task, confirmed)) return;
        if (confirmed.state === 'merged') return await acceptMerge(confirmed);
        const finalReview = await engine.broker.readCurrentReview(task, [], provider);
        const ready = await observe(confirmed, finalReview);

        if (ready !== 'merge') return ready === 'refresh';
        if (!(await engine.confirmReviewCompletion(task, confirmed, finalReview))) return;
        engine.broker.assertFindingCheckpoint(task.id, checkpoint);
        if (stopping() || !enabled(store, store.getTask(task.id))) return;
        const commit = await engine.broker.outbox.perform(
          task.id,
          key,
          input,
          async () => {
            record('uncertain', 'Waiting for GitHub to confirm the previous merge request');
            return send(revision.head);
          },
          async () => {
            const remote = await engine.broker.readReviewPR(task, provider);
            return remote.state === 'merged' &&
              sameRevision(remote, revision) &&
              samePullRequestTarget(task.pr, remote) &&
              remote.mergeCommit
              ? { found: true, value: remote.mergeCommit }
              : { found: false };
          },
          (error) =>
            error instanceof AppError && /^provider_(403|404|405|409|422)$/.test(error.code),
        );
        settleMerged({ ...confirmed, state: 'merged', mergeCommit: commit }, checkpoint);
      } catch (error) {
        const pending = store.db
          .prepare("SELECT 1 FROM operations WHERE id=? AND status='pending'")
          .get(key);
        const status = error instanceof AppError && /^provider_([0-9]{3})$/.exec(error.code);
        const findingsUnavailable =
          error instanceof AppError && error.code === 'feedback_unconfirmed';
        record(
          pending ? 'uncertain' : 'waiting',
          pending
            ? 'Waiting for GitHub to confirm the previous merge request'
            : findingsUnavailable
              ? 'Published findings could not be confirmed. Retry review before merging.'
              : status
                ? `GitHub refused the auto-merge check (HTTP ${status[1]})`
                : 'Could not check GitHub auto-merge',
        );
      }
    });
    if (recheck && !stopping() && enabled(store, store.getTask(candidate.id))) {
      try {
        await engine.reconcile(candidate.id);
      } catch {
        store.event(candidate.id, 'automerge.recheck_failed', { head: candidate.revision?.head });
      }
    }
  }
}
