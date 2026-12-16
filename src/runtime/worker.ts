import { isDeepStrictEqual } from 'node:util';
import { dynamicTools } from '../core/broker.js';
import { assertReviewNotDismissed } from '../core/review-evidence.js';
import {
  conflictReviewHandle,
  historicalPublicationChangeKey,
  identifyPublishedFeedback,
  obsoleteConflictPins,
  readHistoricalPublication,
  savedCorrectionPublication,
} from '../core/review-recovery.js';
import { reviewDecisionTool } from '../core/review-decisions.js';
import { retryConfirmedSubmission } from '../core/ticket-workflow.js';
import { sameOpenTarget, sameReviewTarget, staleConflictPreparation } from '../core/pr-routing.js';
import { GitHubRetryError, githubWait } from '../providers/github-quota.js';
import { autoMergeEnabled, pollAutoMerge, reviewMergeWait } from '../core/auto-merge.js';
import { confirmedSupersededDraft, type Engine } from '../core/engine.js';
import type { Job, PullRequest, ResourceStatus, Task } from '../core/types.js';
import { AppError, now, sameRevision, sameAgentProfile, prRef, isTicket } from '../core/types.js';
import { redact, redactEvent } from '../core/security.js';
import type { AgentRuntime } from './agent.js';
import { Workspaces, git } from './workspaces.js';
import { DemoProvider } from '../providers/demo.js';
import { buildContext, publishedFixFeedback } from './context.js';
import { readSourceReview, sourcePublications, sourceReviewTool } from './review-sources.js';
import { workspaceScope } from '../core/workspace-registry.js';
import { realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { reviewCheckNames } from './review-ci.js';
import {
  reconcileWorkerPools,
  saveWorkerSlots,
  selectWorker,
  workerSlots,
} from '../core/worker-pool.js';

export class Worker {
  private active = new Map<string, AbortController>();
  private readonly readingBeforeStart = new Set<string>();
  private runningJobs = new Map<string, Job>();
  private finalizing = new Set<string>();
  private pendingRuns = new Set<Promise<void>>();
  private submitting = new Set<string>();
  private taskRuns = new Map<Promise<void>, string>();
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private stopped = false;
  private lastPoll = 0;
  private readonly githubPolls = new Map<
    string,
    { state: Task['state']; generation: number; at: number }
  >();
  private mergeRun?: Promise<void>;
  private tickDone: Promise<void> = Promise.resolve();
  private lastCleanup = 0;
  private lastArcRelease = 0;
  private reservedGroups = new Set<string>();
  updateAuthorGroupGeneration(groupId: string, generation: number) {
    for (const job of this.runningJobs.values())
      if (job.groupId === groupId && job.role === 'author') job.groupGeneration = generation;
  }
  reserveGroup(id: string) {
    if (
      this.reservedGroups.has(id) ||
      [...this.runningJobs.values()].some((job) => job.role === 'reviewer' && job.groupId === id)
    )
      return false;
    this.reservedGroups.add(id);
    return true;
  }
  releaseGroup(id: string) {
    this.reservedGroups.delete(id);
  }
  isFinalizing(jobId: string) {
    return this.finalizing.has(jobId);
  }
  private track(taskId: string, run: Promise<void>) {
    this.taskRuns.set(run, taskId);
    void run.then(
      () => this.taskRuns.delete(run),
      () => this.taskRuns.delete(run),
    );
  }
  async waitForGroup(groupId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const pending = (async () => {
      await this.tickDone;
      signal?.throwIfAborted();
      await Promise.allSettled(
        [...this.taskRuns.entries()]
          .filter(([, taskId]) => this.engine.store.getTask(taskId).groupId === groupId)
          .map(([run]) => run),
      );
    })();
    if (!signal) return pending;
    let onAbort!: () => void;
    const interrupted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([pending, interrupted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
  autoCleanup?: () => Promise<unknown>;
  refreshIssueSource?: (id: string) => Promise<void>;
  autoSubmit?: (id: string) => Promise<unknown>;
  effectiveAgentLimit() {
    return this.engine.store.setting<number>('worker.maxAgents') ?? this.maxAgents;
  }

  constructor(
    readonly engine: Engine,
    private workspaces: Workspaces,
    private liveRuntime: AgentRuntime,
    private demoRuntime: AgentRuntime,
    private resourceCheck: () => ResourceStatus,
    private pollMs = 15000,
    private maxAgents = 1,
  ) {
    engine.onCancel = (id) => this.active.get(id)?.abort();
  }
  start() {
    this.engine.recoverInterruptedJobs();
    this.engine.restoreMergeWaits();
    this.engine.recoverLostFixes();
    this.engine.recoverReviewRoundLimits();
    this.timer = setInterval(() => {
      void this.tick().catch((error) =>
        this.engine.store.event('_system', 'worker.error', { error: redact(String(error)) }),
      );
    }, 1000);
    void this.tick().catch((error) =>
      this.engine.store.event('_system', 'worker.error', { error: redact(String(error)) }),
    );
  }
  async tick() {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    let finishTick!: () => void;
    this.tickDone = new Promise((resolve) => {
      finishTick = resolve;
    });
    try {
      const store = this.engine.store;
      const resources = this.resourceCheck();
      if (Date.now() - this.lastArcRelease > 15000) {
        this.lastArcRelease = Date.now();
        for (const task of store
          .tasks()
          .filter(
            (task) =>
              task.state === 'complete' &&
              !store.busy(task.id) &&
              (!task.groupId || !store.getGroup(task.groupId).deletion),
          )) {
          for (const role of ['author', 'reviewer'] as const) {
            if (!task.arcWorkspaces?.[role]?.managed) continue;
            try {
              await this.workspaces.parkArc(task, role);
            } catch (error) {
              store.event(task.id, 'arc.copy_preserved', { error: redact(String(error)) });
            }
          }
        }
        for (const task of store.tasks())
          if (
            task.ref.provider === 'arcadia' &&
            (!task.groupId || !store.getGroup(task.groupId).deletion) &&
            task.ref.kind !== 'ticket' &&
            task.arcWorkspaces?.author &&
            !store.busy(task.id) &&
            task.pendingAuthorHead === task.revision?.head &&
            task.pr?.head === task.revision?.head
          ) {
            try {
              await this.engine.lock(task.id, async () => {
                const current = store.getTask(task.id);
                if (
                  store.busy(current.id) ||
                  current.ref.kind === 'ticket' ||
                  !current.arcWorkspaces?.author ||
                  current.pendingAuthorHead !== current.revision?.head ||
                  current.pr?.head !== current.revision?.head
                )
                  return;
                await this.workspaces.releaseArc(current, 'author');
                store.saveTask(current);
                store.event(current.id, 'author.workspace_released');
              });
            } catch (error) {
              store.event(task.id, 'author.workspace_preserved', { error: redact(String(error)) });
            }
          }
      }
      if (!resources.ok && this.active.size) {
        for (const id of this.active.keys())
          await this.engine.interruptTask(
            id,
            `${resources.reasons.join('; ')}. Existing work was preserved.`,
            'resource.pause',
          );
      }
      if (
        !resources.ok &&
        resources.reasons.some((r) => r.includes('Disk')) &&
        this.autoCleanup &&
        !this.active.size &&
        Date.now() - this.lastCleanup > 300000
      ) {
        this.lastCleanup = Date.now();
        await this.autoCleanup();
      }
      const poll = Date.now() - this.lastPoll > this.pollMs;
      if (poll) {
        this.lastPoll = Date.now();
        const tasks = store.tasks();
        for (const task of tasks.filter(confirmedSupersededDraft)) {
          if (
            !githubWait(store, task.ref) &&
            autoMergeEnabled(store, task) &&
            !store.busy(task.id)
          ) {
            try {
              await this.engine.review(task.id, true);
            } catch (error) {
              store.event(task.id, 'review.recovery_failed', { error: redact(String(error)) });
            }
            if (this.stopped) return;
          }
        }
        for (const task of tasks) {
          if (githubWait(store, task.ref)) continue;
          if (
            this.refreshIssueSource &&
            task.ref.provider === 'github' &&
            !isTicket(task) &&
            task.source?.kind === 'local'
          ) {
            try {
              await this.refreshIssueSource(task.id);
            } catch (error) {
              store.event(task.id, 'ticket.source_refresh_failed', {
                error: redact(String(error)),
              });
            }
          }
          if (
            task.state === 'needs_input' &&
            task.fixingMergeConflict &&
            task.resumeState === 'fixing'
          ) {
            try {
              await this.engine.restorePendingConflict(task.id, (t) =>
                this.workspaces.pendingConflictBase(t),
              );
            } catch (error) {
              store.event(task.id, 'conflict.recovery_failed', { error: redact(String(error)) });
            }
            if (this.stopped) return;
          }
          if (
            task.state === 'needs_input' &&
            (task.resumeState === 'fixing' || task.resumeState === 'needs_input') &&
            !task.fixingMergeConflict &&
            task.ref.provider === 'github'
          ) {
            try {
              await this.engine.recoverInterruptedFix(task.id, (t) =>
                this.workspaces.commitFix(t, 'Preserve review fixes before conflict resolution'),
              );
            } catch (error) {
              store.event(task.id, 'conflict.recovery_failed', { error: redact(String(error)) });
            }
            if (this.stopped) return;
          }
          if (
            task.state === 'needs_input' &&
            !staleConflictPreparation(task) &&
            (task.resumeState === 'reviewing' || task.resumeState === 'awaiting_push') &&
            task.ref.provider === 'github'
          ) {
            try {
              await this.engine.retryInterruptedStep(task.id);
            } catch (error) {
              store.event(task.id, 'review.recovery_failed', { error: redact(String(error)) });
            }
            if (this.stopped) return;
          } else if (
            [
              'awaiting_publication',
              'awaiting_push',
              'awaiting_checks',
              'awaiting_plan_approval',
              'reviewing',
              'fixing',
            ].includes(task.state) ||
            (staleConflictPreparation(task) && autoMergeEnabled(store, task))
          ) {
            if (task.ref.provider === 'github') {
              const active = store.activeJobs(task.id);
              // A queued job reads its pinned PR on admission. Do not poll its empty slot.
              if (active.length && active.every((job) => job.status === 'queued')) continue;
              const previous = this.githubPolls.get(task.id),
                at = Date.now();
              if (
                previous?.generation === task.generation &&
                previous.state === task.state &&
                at - previous.at < 4 * this.pollMs
              )
                continue;
              this.githubPolls.set(task.id, { state: task.state, generation: task.generation, at });
            }
            try {
              await this.engine.reconcile(task.id);
              if (this.stopped) return;
            } catch (error) {
              store.event(task.id, 'reconcile.failed', {
                error: redact(String(error)),
              });
            }
          }
        }
      }
      if (this.stopped) return;
      if (this.autoSubmit && resources.ok)
        for (const task of store.tasks()) {
          if (
            ((isTicket(task) &&
              (task.state === 'ready_for_review' ||
                (poll && retryConfirmedSubmission(store, task)))) ||
              (poll &&
                !isTicket(task) &&
                task.state === 'awaiting_push' &&
                task.pendingAuthorHead)) &&
            !store.busy(task.id) &&
            !githubWait(store, task.ref) &&
            !this.submitting.has(task.id)
          ) {
            this.submitting.add(task.id);
            const submission = this.autoSubmit(task.id).then(
              () => {},
              (error) => {
                store.event(task.id, 'ticket.submission_failed', { error: redact(String(error)) });
              },
            );
            this.pendingRuns.add(submission);
            this.track(task.id, submission);
            void submission.finally(() => {
              this.pendingRuns.delete(submission);
              this.submitting.delete(task.id);
            });
          }
        }
      for (const task of store.tasks())
        if (
          (task.state === 'queued' || (poll && task.state === 'awaiting_review_checks')) &&
          !store.busy(task.id) &&
          !githubWait(store, task.ref)
        ) {
          try {
            await this.engine.review(task.id);
            if (this.stopped) return;
          } catch (error) {
            if (error instanceof GitHubRetryError) continue;
            const current = store.getTask(task.id);
            if (
              current.generation === task.generation &&
              current.state === task.state &&
              !store.busy(current.id)
            ) {
              current.state = 'needs_input';
              current.reason = redact(String(error));
              store.saveTask(current);
              store.event(task.id, 'review.start_failed', { error: current.reason });
              store.event(task.id, 'task.state', { state: current.state, reason: current.reason });
            }
          }
        }
      if (this.stopped) return;
      for (const task of store.tasks())
        if (
          task.state === 'awaiting_publication' &&
          !(task.partialReview?.retryAt && task.partialReview.retryAt > Date.now()) &&
          !store.busy(task.id) &&
          !githubWait(store, task.ref)
        ) {
          try {
            await this.engine.publish(task.id);
            if (this.stopped) return;
          } catch (error) {
            if (error instanceof GitHubRetryError) continue;
            const current = store.getTask(task.id);
            if (
              current.generation === task.generation &&
              current.state === 'awaiting_publication' &&
              !store.busy(current.id)
            ) {
              if (
                current.partialReview &&
                error instanceof AppError &&
                [
                  'draft_unconfirmed',
                  'publication_unconfirmed',
                  'provider_unreachable',
                  'provider_500',
                  'provider_502',
                  'provider_503',
                  'provider_504',
                ].includes(error.code)
              ) {
                current.partialReview.retryAt = Date.now() + this.pollMs;
                store.saveTask(current);
                store.event(task.id, 'publication.deferred', { errorCode: error.code });
                continue;
              }
              current.state = 'needs_input';
              current.reason = redact(String(error));
              store.saveTask(current);
              store.event(task.id, 'publication.failed', { error: current.reason });
              store.event(task.id, 'task.state', {
                state: current.state,
                reason: current.reason,
                previousState: 'awaiting_publication',
              });
            }
          }
        }
      const tasks = store.tasks();
      for (const task of tasks)
        if (task.deferredWorkerInstructions?.length && !store.busy(task.id))
          await this.engine.deliverWorkerInstruction(task.id);
      // Authors may be independent; each shared reviewer thread has one worker.
      reconcileWorkerPools(store, this.maxAgents);
      const awaitingMerge = reviewMergeWait(store, tasks);
      const limit = Math.max(
        1,
        Math.min(8, store.setting<number>('worker.maxAgents') ?? this.maxAgents),
      );
      while (!this.stopped && this.active.size < limit && this.resourceCheck().ok) {
        const job = store.claim(
          (candidate) =>
            !this.active.has(candidate.taskId) &&
            !githubWait(store, store.getTask(candidate.taskId).ref) &&
            !awaitingMerge(candidate) &&
            (!candidate.groupId ||
              (() => {
                const group = store.getGroup(candidate.groupId!);
                if (
                  group.daddyState === 'paused' ||
                  group.daddyState === 'archived' ||
                  group.resourceWait?.state === 'repairing' ||
                  group.deletion
                )
                  return false;
                if (candidate.role === 'reviewer') return !this.reservedGroups.has(group.id);
                const task = store.getTask(candidate.taskId);
                if (
                  group.daddyState === 'needs_input' &&
                  candidate.kind === 'fix' &&
                  task.ciRepairRevision &&
                  !candidate.deferredResult
                )
                  return false;
                if (
                  group.orchestrated &&
                  !selectWorker(
                    workerSlots(store, group),
                    group,
                    task,
                    group.worker ?? this.engine.defaultAgents().worker,
                  )
                )
                  return false;
                return (
                  candidate.kind === 'chat' ||
                  !(task.dependsOn ?? []).some((id) => store.getTask(id).state !== 'complete')
                );
              })()) &&
            !(
              candidate.role === 'reviewer' &&
              candidate.groupId &&
              [...this.runningJobs.values()].some(
                (active) => active.role === 'reviewer' && active.groupId === candidate.groupId,
              )
            ),
          (claimed) => {
            if (claimed.kind === 'fix' && !claimed.deferredResult) {
              const task = store.getTask(claimed.taskId);
              if (sameRevision(task.ciRepairRevision, task.revision)) claimed.preparingCIFix = true;
            }
            if (claimed.role === 'author' && claimed.groupId) {
              const group = store.getGroup(claimed.groupId);
              if (!group.orchestrated) return;
              const task = store.getTask(claimed.taskId);
              const slots = workerSlots(store, group);
              const slot = selectWorker(
                slots,
                group,
                task,
                group.worker ?? this.engine.defaultAgents().worker,
              );
              if (!slot) throw new AppError('worker_unavailable', 'No eligible worker is free');
              if (slot.taskId) return;
              slot.taskId = task.id;
              if (task.workerRequest) {
                const requestedSlot = task.workerRequest.slot;
                task.workerRequest.slot = undefined;
                if (task.workerRequest.profile) slot.profile = task.workerRequest.profile;
                const profile = slot.profile ?? group.worker ?? this.engine.defaultAgents().worker;
                if (
                  profile &&
                  (!sameAgentProfile(task.agents?.worker, profile) ||
                    (claimed.kind !== 'plan' && !sameAgentProfile(claimed.profile, profile)))
                ) {
                  if (claimed.kind !== 'plan') claimed.profile = profile;
                  this.engine.applyAuthorProfile(task, profile);
                  for (const job of store.activeJobs(task.id))
                    if (
                      job.id !== claimed.id &&
                      job.role === 'author' &&
                      job.kind !== 'plan' &&
                      job.status === 'queued' &&
                      job.generation === task.generation
                    )
                      store.saveJob({ ...job, profile });
                }
                if (requestedSlot || profile) store.saveTask(task);
              }
              saveWorkerSlots(store, group, slots);
            }
          },
        );
        if (job) {
          const running = this.run(job);
          this.pendingRuns.add(running);
          this.track(job.taskId, running);
          void running.finally(() => this.pendingRuns.delete(running));
        } else break;
      }
      if (poll && !this.stopped && resources.ok && !this.mergeRun) {
        const run = pollAutoMerge(this.engine, () => this.stopped)
          .catch((error) => {
            store.event('_system', 'automerge.error', { error: redact(String(error)) });
          })
          .finally(() => {
            this.mergeRun = undefined;
            this.pendingRuns.delete(run);
          });
        this.mergeRun = run;
        this.pendingRuns.add(run);
      }
    } finally {
      this.ticking = false;
      finishTick();
    }
  }
  private async run(job: Job) {
    const abort = new AbortController();
    this.active.set(job.taskId, abort);
    this.runningJobs.set(job.taskId, job);
    const store = this.engine.store;
    const cancelled = () => this.stopped || abort.signal.aborted;
    const parkInitialRead = (state: Task['state']) => {
      const current = store.getTask(job.taskId);
      const stillOwned =
        !abort.signal.aborted &&
        current.generation === job.generation &&
        current.state === state &&
        store.activeJobs(job.taskId).some((j) => j.id === job.id && j.status === 'running');
      job.status = stillOwned ? 'queued' : 'cancelled';
    };
    let feedbackAdmissionStarted = false;
    let completionSaved = false;
    try {
      let task = store.getTask(job.taskId);
      const isolatedReview =
        job.kind === 'verify_merge' || (job.kind === 'review' && isTicket(task));
      const group = task.groupId ? store.getGroup(task.groupId) : undefined;
      if (job.role === 'reviewer' && group) {
        if (job.groupGeneration !== group.generation)
          throw new Error('The shared reviewer configuration changed before this job started');
        if (!isolatedReview) task.reviewerThreadId = group.reviewerThreadId;
      }
      if (!job.profile)
        throw new AppError(
          'agent_profile_missing',
          'The queued job has no frozen agent profile; queue a new turn',
        );
      delete job.error;
      delete job.errorCode;
      delete job.notBefore;
      delete job.finishedAt;
      store.saveJob(job);
      if (job.deferredResult) {
        completionSaved =
          (await this.engine.completeJob(
            job,
            job.deferredResult,
            job.kind === 'fix' &&
              job.deferredResult.status === 'incomplete' &&
              !task.fixingMergeConflict
              ? (t) =>
                  this.workspaces.commitFix(
                    t,
                    'Preserve review fixes before conflict resolution',
                    abort.signal,
                  )
              : undefined,
          )) === true;
        delete job.deferredResult;
        job.status = 'completed';
        return;
      }
      const repairingCI = job.kind === 'fix' && sameRevision(task.ciRepairRevision, task.revision);
      let startingPR: PullRequest | undefined;
      if (repairingCI) {
        startingPR = await this.engine.admitCIFix(job);
        if (!startingPR || abort.signal.aborted) {
          if (job.status !== 'queued') job.status = 'cancelled';
          return;
        }
      } else if (!isTicket(task) && !(job.kind === 'review' && task.reviewAdmission)) {
        this.readingBeforeStart.add(task.id);
        try {
          startingPR = await this.engine.broker.readReviewPR(task);
        } catch (error) {
          if (!cancelled()) throw error;
          parkInitialRead(task.state);
          return;
        } finally {
          this.readingBeforeStart.delete(task.id);
        }
        if (cancelled()) {
          parkInitialRead(task.state);
          return;
        }
      }
      const observedMerge = startingPR;
      if (
        (job.kind === 'verify_merge' ||
          (job.kind === 'review' && observedMerge?.state === 'merged')) &&
        observedMerge &&
        (await this.engine.lock(task.id, () =>
          this.engine.conflictingObservedMerge(store.getTask(task.id), observedMerge),
        ))
      )
        throw new AppError('merge_unconfirmed', 'The merged revision changed before verification');
      if (
        startingPR &&
        task.pendingAuthorHead &&
        task.pendingAuthorHead !== startingPR.head &&
        !task.pendingFix
      ) {
        const observedPR = startingPR;
        task = await this.engine.lock(task.id, async () => {
          const latest = store.getTask(job.taskId);
          if (latest.generation === job.generation && latest.state !== 'paused')
            await this.engine.retireIncludedFix(latest, observedPR);
          return latest;
        });
        if (task.generation !== job.generation || task.state === 'paused') {
          job.status = 'cancelled';
          return;
        }
      }
      if (
        job.kind === 'fix' &&
        startingPR &&
        (!sameOpenTarget(task.pr, startingPR) ||
          task.pr?.targetCloneUrl !== startingPR.targetCloneUrl)
      )
        throw new AppError('stale_feedback', 'The PR branches changed before the author started');
      const revisingPlan = job.kind === 'plan' && !isTicket(task);
      if (job.kind === 'review' && startingPR && !sameOpenTarget(task.pr, startingPR)) {
        await this.engine.reconcile(task.id);
        job.status = 'cancelled';
        return;
      }
      if (
        revisingPlan &&
        startingPR &&
        !(await this.engine.canContinueReviewPlan(task, startingPR))
      ) {
        await this.engine.reconcile(task.id);
        job.status = 'cancelled';
        return;
      }
      if (
        job.kind === 'review' &&
        startingPR &&
        (await this.engine.deferQueuedReview(job, startingPR))
      ) {
        job.status = 'cancelled';
        return;
      }
      if (job.kind === 'fix' && startingPR && !sameOpenTarget(task.pr, startingPR)) {
        await this.engine.reconcile(task.id);
        job.status = 'cancelled';
        return;
      }
      if (
        job.kind === 'fix' &&
        ((task.feedbackRecheck && task.partialReview) || task.fixingMergeConflict) &&
        startingPR &&
        (await this.engine.promotePublishedPartialFix(job, startingPR))
      ) {
        job.status = 'cancelled';
        return;
      }
      const transferWaitingFix = async (pr: PullRequest) => {
        if (job.kind !== 'fix' || !job.initialConflictBase) return false;
        const refresh = await this.engine.refreshWaitingConflict(job, pr);
        if (!refresh) return false;
        job.status = refresh === 'wait' ? 'queued' : 'cancelled';
        if (refresh === 'wait') job.notBefore = new Date(Date.now() + 5000).toISOString();
        return true;
      };
      if (startingPR && (await transferWaitingFix(startingPR))) return;
      if (abort.signal.aborted) {
        job.status = 'cancelled';
        return;
      }
      if (
        startingPR &&
        !revisingPlan &&
        !sameRevision(startingPR, task.revision) &&
        !(
          job.kind === 'fix' &&
          (await this.engine.fixCanContinueOnAdvancedBase(task, startingPR, job.timeoutRetry))
        )
      ) {
        if (
          job.kind === 'review' &&
          task.ref.provider === 'github' &&
          startingPR.head === task.revision?.head
        ) {
          const updated = await this.engine.reconcile(task.id);
          if (updated.generation !== job.generation) {
            job.status = 'cancelled';
            return;
          }
        }
        if (job.kind === 'fix' && job.timeoutRetry && task.fixingMergeConflict)
          throw new AppError(
            'conflict_target_changed',
            'The PR head or target history changed. The partial merge is preserved in the worker copy.',
          );
        throw new AppError(
          'stale_revision',
          'The PR changed before the queued job started. Reconcile and review the new revision.',
        );
      }
      if (
        job.kind === 'verify_merge' &&
        (startingPR?.state !== 'merged' ||
          !sameReviewTarget(task.pr, startingPR) ||
          startingPR.mergeCommit !== task.pr?.mergeCommit)
      )
        throw new AppError('merge_unconfirmed', 'The merged revision changed before verification');
      const repairingConflict = job.kind === 'fix' && task.fixingMergeConflict === true;
      if (repairingConflict) this.engine.requireConflictRepair(task, startingPR);
      const demo = task.ref.provider === 'demo';
      const oldConflictPins = job.kind === 'fix' ? obsoleteConflictPins(store, task) : [];
      const cwd = demo
        ? this.workspaces.dataDir
        : isTicket(task)
          ? await this.workspaces.prepareTicket(task, job.role, abort.signal)
          : job.kind === 'fix' && task.ref.provider === 'github'
            ? await this.workspaces.prepare(task, job.role, abort.signal, oldConflictPins)
            : await this.workspaces.prepare(
                task,
                revisingPlan ? 'reviewer' : job.role,
                abort.signal,
              );
      if (task.kind === 'plan' && (job.kind === 'review' || job.kind === 'verify_merge')) {
        if (demo)
          task.planDocuments = [
            {
              path: 'plans/session-guard.md',
              body: '# Session generation guard\nCapture generation on dispatch and reject stale callbacks. Add a regression test for session replacement.',
            },
          ];
        else if (task.ref.provider === 'arcadia')
          task.planDocuments = await this.workspaces.arcPlanDocuments(task, cwd);
        else {
          const paths = (
            await git(
              [
                'diff',
                '--name-only',
                '--diff-filter=AM',
                '-z',
                `${task.revision!.base}...${task.revision!.head}`,
                '--',
                '*.md',
              ],
              cwd,
            )
          )
            .split('\0')
            .filter(Boolean);
          task.planDocuments = [];
          let total = 0;
          for (const path of paths) {
            const body = await git(['show', `${task.revision!.head}:${path}`], cwd);
            total += body.length;
            if (total > 300000)
              throw new Error(
                'Plan Markdown exceeds the 300 KB context limit; split the plan into smaller PRs.',
              );
            task.planDocuments.push({ path, body });
          }
        }
        if (!task.planDocuments?.length)
          throw new Error('A plan PR must contain changed Markdown documents.');
      }
      const prepared = task;
      task = store.getTask(job.taskId);
      if (task.generation !== job.generation || abort.signal.aborted)
        throw new AppError('run_cancelled', 'Task changed while its workspace was being prepared');
      task.authorWorktree = prepared.authorWorktree;
      task.authorBaseHead = prepared.authorBaseHead;
      if (job.kind === 'fix') {
        task.obsoleteConflict = prepared.obsoleteConflict;
        task.conflictCheckpoint = prepared.conflictCheckpoint;
      }
      task.reviewerWorktree = prepared.reviewerWorktree;
      task.planDocuments = prepared.planDocuments;
      task.arcWorkspaces = prepared.arcWorkspaces;
      if (isTicket(task)) task.revision = prepared.revision;
      if (job.role === 'reviewer' && group) task.reviewerThreadId = prepared.reviewerThreadId;
      store.saveTask(task);
      if (
        isTicket(task) &&
        task.planning &&
        job.kind === 'implement' &&
        !(await this.engine.checkImplementationPlan(job))
      ) {
        job.status = 'cancelled';
        return;
      }

      const oldCopies =
        job.kind === 'fix' && oldConflictPins.length
          ? await this.workspaces.preservedConflictCopies(task, oldConflictPins, abort.signal)
          : [];
      if (job.kind === 'fix' && job.initialConflictBase && task.reviewRecovery?.plan) {
        const ref = prRef(task);
        const live = await this.engine.broker.readReviewPR(task, this.engine.provider(ref));
        if (await transferWaitingFix(live)) return;
        if (
          !sameOpenTarget(startingPR, live) ||
          !sameRevision(startingPR, live) ||
          startingPR?.targetCloneUrl !== live.targetCloneUrl
        )
          throw new AppError(
            'stale_revision',
            'The PR changed before the queued job started. Reconcile and review the new revision.',
          );
        startingPR = live;
      }
      let preservedCopy: string | undefined;
      let checkedCI = false;

      if (repairingConflict) {
        if (!(await this.engine.admitConflictWork(job, startingPR!))) {
          job.status = 'cancelled';
          return;
        }
        task = store.getTask(job.taskId);
        if (task.generation !== job.generation || abort.signal.aborted)
          throw new AppError('run_cancelled', 'Task changed before the merge was prepared');
        preservedCopy = await this.workspaces.prepareConflict(task, abort.signal);
        if (
          abort.signal.aborted ||
          !(await this.engine.admitConflictWork(job, startingPR!, true))
        ) {
          job.status = 'cancelled';
          return;
        }
        task = store.getTask(job.taskId);
        if (task.generation !== job.generation || abort.signal.aborted)
          throw new AppError('run_cancelled', 'Task changed while the merge was being prepared');
        // Restore historical findings only after verifying their source below.
        if (!task.conflictFeedback) task.feedback = undefined;
      } else if (job.kind === 'fix' && !repairingCI) {
        const ref = prRef(task);
        const provider = this.engine.provider(ref);
        const handle = task.review;
        const original = handle && this.engine.broker.hasReviewObservation(task, handle);
        const actual =
          handle &&
          (await this.engine.broker.readCurrentReview(task, handle, task.snapshot, provider));
        if (actual) assertReviewNotDismissed(actual);
        const freshPR = await this.engine.broker.readReviewPR(task, provider);
        if (
          original &&
          handle?.authorId &&
          ref.provider === 'github' &&
          provider.reviewAccount &&
          (await this.engine.provider(ref).reviewAccount?.()) !== handle.authorId
        )
          throw new AppError(
            'draft_owner_changed',
            'Reconnect the original GitHub account to use the preserved review.',
          );
        if (
          !handle ||
          !actual ||
          actual.revision.head !== freshPR.head ||
          !sameRevision(actual.revision, handle.revision) ||
          (actual.status !== 'missing' &&
            ref.provider === 'github' &&
            handle.authorId &&
            actual.authorId !== handle.authorId) ||
          !sameOpenTarget(task.pr, freshPR) ||
          !sameReviewTarget(startingPR, freshPR) ||
          !sameRevision(startingPR, freshPR) ||
          freshPR.draft
        )
          throw new AppError(
            'stale_feedback',
            'The published review or PR changed before the author started; feedback was not released.',
          );
        task = store.getTask(job.taskId);
        if (task.generation !== job.generation || abort.signal.aborted)
          throw new AppError('run_cancelled', 'Task changed while feedback was being read');
        // Admission can replace a fix with a recheck when its publication was withdrawn.
        if (!(await this.engine.admitReviewWork(job, actual, freshPR))) {
          job.status = 'cancelled';
          return;
        }
        task = store.getTask(job.taskId);
      } else if (repairingCI && startingPR) {
        const observed = await this.engine.admitCIFix(job);
        if (!observed || abort.signal.aborted) {
          if (job.status !== 'queued') job.status = 'cancelled';
          return;
        }
        const publication =
          task.reviewAdmission && task.snapshot?.status === 'published'
            ? await this.engine.readHeldPublication(task, observed, undefined, true)
            : await this.engine.readPreviousPublication(task, observed, true);
        const pr = publication?.pr ?? observed;
        const current = store.getTask(job.taskId);
        if (current.generation !== job.generation || abort.signal.aborted)
          throw new AppError('run_cancelled', 'Task changed while feedback was being read');
        if (!(await this.engine.admitCIFix(job, pr))) {
          if (job.status !== 'queued') job.status = 'cancelled';
          return;
        }
        if (
          !sameOpenTarget(current.pr, pr) ||
          !sameReviewTarget(startingPR, pr) ||
          !sameRevision(startingPR, pr) ||
          pr.draft
        )
          throw new AppError('stale_feedback', 'The PR changed before CI repair could start');
        task = current;
        task.pr = pr;
        if (publication) {
          if (task.reviewAdmission && task.review?.id === task.reviewAdmission)
            task.snapshot = publication.snapshot;
          task.feedback = publication.snapshot;
        }
        store.saveTask(task);
        checkedCI = true;
        // Preserve historical findings in SQLite without passing them to CI-only work.
        if (!publication) task.feedback = undefined;
      } else if (revisingPlan) {
        const ref = prRef(task);
        const provider = this.engine.provider(ref);
        const actual = await this.engine.broker.readObservedReview(
          task,
          task.review!,
          task.snapshot,
          provider,
        );
        const pr = await this.engine.broker.readReviewPR(task, provider);
        if (abort.signal.aborted)
          throw new AppError('run_cancelled', 'Task changed while feedback was being read');
        if (!(await this.engine.admitReviewWork(job, actual, pr))) {
          job.status = 'cancelled';
          return;
        }
        task = store.getTask(job.taskId);
      }
      if (
        job.kind === 'verify_merge' &&
        (this.engine.heldMergeReviewId(task) || task.previousPublishedReview) &&
        startingPR
      ) {
        const publication = await this.engine.readMergePublications(task, startingPR);
        const current = store.getTask(job.taskId);
        const currentGroup = current.groupId ? store.getGroup(current.groupId) : undefined;
        if (
          current.generation !== job.generation ||
          abort.signal.aborted ||
          (currentGroup &&
            (currentGroup.generation !== job.groupGeneration ||
              currentGroup.deletedAt ||
              currentGroup.deletion ||
              currentGroup.daddyState === 'paused' ||
              currentGroup.daddyState === 'archived'))
        ) {
          job.status = 'cancelled';
          return;
        }
        task = current;
        if (publication.snapshot) task.snapshot = publication.snapshot;
        if (publication.previous) task.feedback = publication.previous;
        task.earlierPublishedFeedback = publication.earlier;
        store.saveTask(task);
      }
      let agentCwd = cwd;
      if (task.scope && !demo) {
        agentCwd = realpathSync(join(cwd, workspaceScope(task.scope)));
        if (!agentCwd.startsWith(realpathSync(cwd) + sep))
          throw new Error('The starting directory escaped its managed workspace');
      }
      // Use the check snapshot from this claim. A restored job may still carry an earlier attempt.
      if (job.kind === 'review' && startingPR && sameRevision(startingPR, task.revision))
        task = { ...task, pr: startingPR };
      const reviewSteps =
        startingPR && reviewCheckNames(task, job)
          ? await this.engine
              .provider(prRef(task))
              .reviewSteps?.(prRef(task), startingPR, cwd, abort.signal)
          : undefined;
      if (
        job.kind === 'review' &&
        (abort.signal.aborted || store.getTask(job.taskId).generation !== job.generation)
      )
        throw new AppError('run_cancelled', 'Task changed while checking review evidence');
      const readOnlyWork =
        job.kind === 'plan' || (task.reportOnly && isTicket(task) && job.kind === 'implement');
      const tools = readOnlyWork
        ? []
        : job.kind === 'verify_merge'
          ? [reviewDecisionTool]
          : isolatedReview
            ? []
            : isTicket(task)
              ? dynamicTools
              : [...dynamicTools, reviewDecisionTool];
      let unconfirmedTools: { name: string; args: unknown; error: GitHubRetryError }[] = [];
      const forgetRetry = (name: string, args: unknown) => {
        unconfirmedTools = unconfirmedTools.filter(
          (tool) => tool.name !== name || !isDeepStrictEqual(tool.args, args),
        );
      };
      const preservedCopies = [
        ...new Set([...oldCopies, ...(preservedCopy ? [preservedCopy] : [])]),
      ];
      const refreshReviewSources =
        job.kind === 'review' &&
        (task.previousPublishedReview ||
          (task.review && this.engine.broker.hasReviewObservation(task, task.review)));
      const loadReviewSources = () => {
        const current = store.getTask(task.id);
        task.snapshot = current.snapshot;
        task.feedback = current.feedback;
        task.sourcePublishedFeedback = current.sourcePublishedFeedback;
        task.earlierPublishedFeedback = current.earlierPublishedFeedback;
      };
      if (abort.signal.aborted) {
        job.status = 'cancelled';
        return;
      }
      const historicalFeedback =
        !task.feedback && (repairingCI || repairingConflict)
          ? store.getTask(task.id).feedback
          : undefined;
      let followsSavedCorrection = false;
      if (historicalFeedback && startingPR) {
        const saved = savedCorrectionPublication(store, task, historicalFeedback);
        // A standalone merge can still use a confirmed publication as a
        // regression reference when the PR returns to the reviewed head.
        const historical =
          !saved && repairingConflict && historicalFeedback.revision.head === startingPR.head
            ? identifyPublishedFeedback(store, task, historicalFeedback)
            : undefined;
        const binding =
          historical &&
          conflictReviewHandle(store, task, {
            reviewId: historical.id,
            snapshot: historicalFeedback,
          });
        const handle = saved ?? (binding?.complete ? binding.review : undefined);
        const ref = prRef(task);
        const provider = this.engine.provider(ref);
        if (handle && (!provider.reviewAccount || handle.authorId)) {
          const actual = await readHistoricalPublication(
            store,
            task,
            startingPR,
            provider,
            handle,
            historicalFeedback,
          ).catch(() => undefined);

          const pr = repairingCI
            ? await this.engine.admitCIFix(job)
            : await this.engine.broker.readReviewPR(task, provider);
          if (!pr) {
            if (job.status !== 'queued') job.status = 'cancelled';
            return;
          }
          checkedCI = repairingCI;
          const current = store.getTask(task.id);
          if (current.generation !== job.generation || abort.signal.aborted) {
            job.status = 'cancelled';
            return;
          }
          if (
            !sameOpenTarget(task.pr, pr) ||
            !sameReviewTarget(startingPR, pr) ||
            !sameRevision(startingPR, pr) ||
            pr.draft
          )
            throw new AppError('stale_feedback', 'The PR changed before the repair could start');
          task.pr = pr;
          current.pr = pr;
          store.saveTask(current);
          if (actual) {
            task.feedback = actual;
            followsSavedCorrection = !!saved;
          }
        }
      }
      if (repairingCI && !checkedCI) {
        const pr = await this.engine.admitCIFix(job);
        if (!pr || abort.signal.aborted) {
          if (job.status !== 'queued') job.status = 'cancelled';
          return;
        }
        task.pr = pr;
      }
      if (job.kind === 'review' && task.feedbackRecheck && startingPR) {
        feedbackAdmissionStarted = true;
        const ready = await this.engine.refreshFeedbackForReview(job, startingPR, () => {
          feedbackAdmissionStarted = false;
        });
        if (!ready) return;
        task = ready;
        abort.signal.throwIfAborted();
      }
      if (job.kind === 'review' && task.reviewLimitResume && !task.reviewAdmission) {
        if (!(await this.engine.admitConfirmedReview(job)) || abort.signal.aborted) {
          job.status = 'cancelled';
          return;
        }
        task = store.getTask(job.taskId);
      }
      const admission = job.kind === 'review' && task.reviewAdmission;
      if (admission) this.readingBeforeStart.add(task.id);
      if (task.pr && (job.kind === 'review' || job.kind === 'verify_merge')) {
        const provider = this.engine.provider(prRef(task));
        for (const snapshot of sourcePublications(task, job)) {
          const handle = identifyPublishedFeedback(store, task, snapshot);
          if (!handle) continue;
          const key = historicalPublicationChangeKey(task, task.pr, handle, snapshot);
          if (store.setting(key) !== 'incomplete') continue;
          await readHistoricalPublication(store, task, task.pr, provider, handle, snapshot);
          if (abort.signal.aborted) {
            job.status = 'cancelled';
            return;
          }
          if (store.setting(key) === 'incomplete')
            throw new GitHubRetryError(
              'github_read_unavailable',
              'Waiting for GitHub to return the known published review comments',
              Date.now() + 15000,
              false,
              503,
            );
        }
      }
      // Check the current draft after reconciling its sources, on first admission and on retry.
      if (refreshReviewSources && !task.reviewAdmission) {
        if (!(await this.engine.refreshOpenReviewSources(job))) {
          job.status = 'cancelled';
          return;
        }
        loadReviewSources();
      }
      if (admission) {
        const ready = await this.engine.checkInitialGitHubDraft(job, cancelled);
        // Let a pause already waiting for the admission lock take effect before handoff.
        const current = await this.engine.lock(task.id, async () => store.getTask(task.id));
        if (cancelled() || current.generation !== job.generation) {
          parkInitialRead('reviewing');
          return;
        }
        if (!ready) {
          job.status = 'cancelled';
          return;
        }
        if (refreshReviewSources) loadReviewSources();
      }
      if (abort.signal.aborted) {
        job.status = 'cancelled';
        return;
      }
      if (task.pr && ['fix', 'review', 'verify_merge'].includes(job.kind))
        this.engine.excludeChangedHistoricalFeedback(task, task.pr);
      const publications =
        job.kind === 'verify_merge' ||
        job.kind === 'fix' ||
        (job.kind === 'review' && !isTicket(task))
          ? sourcePublications(task, job)
          : [];
      const reviewTools = publications.length ? [...tools, sourceReviewTool] : tools;
      if (job.preparingCIFix) {
        if (this.stopped) {
          if (!(await this.engine.preserveUnstartedCIFix(job))) job.status = 'cancelled';
          return;
        }
        delete job.preparingCIFix;
        store.saveJob(job);
      }
      if (job.kind === 'review' && !isTicket(task)) this.engine.broker.assertOpenReview(task);
      const fixFeedback = structuredClone(publishedFixFeedback(task, job)) ?? null;
      if (
        job.kind === 'review' &&
        task.review &&
        this.engine.broker.hasReviewObservation(task, task.review) &&
        task.snapshot?.status === 'draft'
      ) {
        this.engine.broker.assertCurrentDraftObservation(task, task.review, task.snapshot);
        job.checkedDraft = this.engine.broker.checkedDraft(task.review, task.snapshot);
      }
      if (admission) {
        const current = store.getTask(task.id);
        delete current.reviewLimitResume;
        delete task.reviewLimitResume;
        delete current.reviewAdmission;
        delete task.reviewAdmission;
        store.saveTask(current);
        this.readingBeforeStart.delete(task.id);
      }
      // Keep late tool responses from changing the draft attached to the returned report.
      const toolJob = job.checkedDraft ? { ...job } : job;
      const result = await (demo ? this.demoRuntime : this.liveRuntime).run({
        task,
        job,
        reviewSteps,
        cwd: agentCwd,
        ...(readOnlyWork && { execution: 'sandbox' as const }),
        readPaths: demo ? [] : [...(this.workspaces.readPaths?.(task) ?? []), ...preservedCopies],
        prompt: buildContext(store, task, job, [
          !!followsSavedCorrection &&
            'The published feedback is from the earlier saved correction. Use it as a regression reference for this repair and check the current diff independently.',
          preservedCopy &&
            `Earlier uncommitted work is preserved at ${preservedCopy}. Inspect its Git diff and untracked files. Reconcile relevant changes with the current merge in your active checkout, leave unrelated files in the preserved copy, and account for the earlier work in your report.`,
          ...preservedCopies
            .filter((path) => path !== preservedCopy)
            .map(
              (path) =>
                `Earlier work is preserved at ${path}. Inspect the saved changes and carry forward what still applies to the current revision.`,
            ),
          job.kind === 'review' &&
            task.draftRecheck &&
            `The target branch advanced. Independently recheck each remaining draft finding (${task.draftRecheck.commentIds.join(', ')}). For every finding still valid, call edit_comment with its native ID and the verified text (omit the service marker). Remove obsolete findings with a reason. Call set_summary with your current assessment. Publication waits for these checks.`,
        ]),
        signal: abort.signal,
        tools: reviewTools,
        ...(job.role === 'reviewer' &&
          (job.kind === 'review' || job.kind === 'verify_merge') && {
            onTurnUsage: (usage) => {
              if (!abort.signal.aborted) store.saveTurnUsage(job.id, usage);
            },
          }),
        onSession: (threadId, turnId, initialUsage) => {
          const current = store.getTask(job.taskId);
          if (current.generation !== job.generation || abort.signal.aborted) return;
          if (job.role === 'reviewer' && current.groupId) {
            const shared = store.getGroup(current.groupId);
            if (shared.generation !== job.groupGeneration) return;
            if (!isolatedReview) {
              if (shared.reviewerThreadId && shared.reviewerThreadId !== threadId)
                throw new Error('The shared reviewer returned a different thread identity');
              shared.reviewerThreadId = threadId;
              store.saveGroup(shared);
            }
          }
          if (
            job.role === 'author' &&
            job.kind !== 'plan' &&
            current.agents?.worker &&
            current.agents.worker.engine !== job.profile?.engine
          )
            return;
          if (job.kind === 'plan' && current.planning) {
            const planning = current.planning;
            // A pre-upgrade planner-only thread still serves its clarifications.
            planning.sharedThread =
              threadId === current.authorThreadId ||
              threadId !== planning.threadId ||
              planning.sharedThread === true;
            planning.threadId = threadId;
            if (planning.sharedThread && current.agents?.worker.engine === job.profile?.engine)
              current.authorThreadId = threadId;
          } else if (job.role === 'author') current.authorThreadId = threadId;
          else current.reviewerThreadId = threadId;
          store.saveTask(current);
          const attached = { ...job, threadId, turnId };
          if (initialUsage) {
            // Commit the confirmed turn and its early counters before recording the event.
            store.transaction(() => {
              store.saveJob(attached);
              store.saveTurnUsage(job.id, initialUsage);
            });
          } else store.saveJob(attached);
          job.threadId = threadId;
          job.turnId = turnId;
          store.event(
            job.taskId,
            'session.attached',
            { role: job.role, threadId, turnId, profile: job.profile, groupId: job.groupId },
            job.id,
          );
        },
        onEvent: (type, data) => store.event(job.taskId, type, redactEvent(data), job.id),
        onTool: async (name, args, callId) => {
          try {
            if (abort.signal.aborted)
              throw new AppError('run_cancelled', 'Run is no longer active');
            if (name === sourceReviewTool.name) {
              const current = store.getTask(task.id);
              if (
                !reviewTools.includes(sourceReviewTool) ||
                current.generation !== job.generation ||
                current.state !== (job.kind === 'fix' ? 'fixing' : 'reviewing') ||
                !sameRevision(current.revision, task.revision) ||
                current.pr?.mergeCommit !== task.pr?.mergeCommit ||
                (current.groupId &&
                  store.getGroup(current.groupId).generation !== job.groupGeneration)
              )
                throw new AppError(
                  'role_forbidden',
                  'Source reviews are unavailable to this run',
                  403,
                );
              return readSourceReview(publications, args);
            }
            if (name === reviewDecisionTool.name) {
              if (!tools.includes(reviewDecisionTool))
                throw new AppError(
                  'role_forbidden',
                  'Decision history is unavailable to this run',
                  403,
                );
              return this.engine.broker.readDecisions(job, task, args);
            }
            const value = await this.engine.broker.call(toolJob, name, args, callId);
            if (unconfirmedTools.length) forgetRetry(name, args);
            return value;
          } catch (error) {
            if (job.kind === 'review' && error instanceof GitHubRetryError) {
              forgetRetry(name, args);
              unconfirmedTools.push({ name, args: structuredClone(args), error });
            }
            throw error;
          }
        },
      });
      job.checkedDraft = toolJob.checkedDraft && structuredClone(toolJob.checkedDraft);
      // The model may already have retried the exact operation during this turn.
      const pendingRetry = unconfirmedTools.at(-1);
      if (pendingRetry) throw pendingRetry.error;
      // Finish recording any saved commit before considering a forced model switch.
      if (job.role === 'author') this.finalizing.add(job.id);
      task = store.getTask(job.taskId);
      if (
        !abort.signal.aborted &&
        task.generation === job.generation &&
        isTicket(task) &&
        job.kind === 'implement' &&
        !task.reportOnly &&
        result.status === 'completed' &&
        result.checkedHead === task.revision?.head
      ) {
        const head = demo
          ? job.id.replaceAll('-', '').padEnd(40, '0')
          : await this.workspaces.commitTicket(
              task,
              `${task.source?.key ?? 'Ticket'}: implement requirements`,
              abort.signal,
            );
        const latest = store.getTask(task.id);
        if (latest.generation === job.generation && !abort.signal.aborted) {
          latest.pendingAuthorHead = head;
          store.saveTask(latest);
        }
      }
      if (!abort.signal.aborted) {
        if (
          demo &&
          job.kind === 'fix' &&
          result.status === 'completed' &&
          !result.disputedCommentIds?.length &&
          result.checkedHead === task.revision?.head &&
          task.generation === job.generation
        )
          await new DemoProvider(store).advance(prRef(task));
        const saveFix =
          !demo && job.kind === 'fix'
            ? (current: Task) =>
                this.workspaces.commitFix(
                  current,
                  repairingConflict
                    ? 'Resolve conflict with the target branch'
                    : repairingCI
                      ? 'Fix failing CI'
                      : `Address review feedback (round ${current.round})`,
                  abort.signal,
                )
            : undefined;
        try {
          completionSaved =
            (await this.engine.completeJob(job, result, saveFix, fixFeedback)) === true;
        } catch (error) {
          if (error instanceof GitHubRetryError) job.deferredResult = result;
          throw error;
        }
      }
      job.status = abort.signal.aborted ? 'cancelled' : 'completed';
    } catch (error) {
      if (this.readingBeforeStart.has(job.taskId) && cancelled()) {
        parkInitialRead('reviewing');
        return;
      }
      if (abort.signal.aborted && job.preparingCIFix && job.status === 'queued') return;
      const capacity =
        error instanceof AppError && error.code === 'workspace_capacity' && !abort.signal.aborted;
      const quota = error instanceof GitHubRetryError && !abort.signal.aborted;
      job.status = capacity || quota ? 'queued' : abort.signal.aborted ? 'cancelled' : 'failed';
      job.error = redact(String(error));
      if (error instanceof AppError) job.errorCode = error.code;
      if (quota) job.notBefore = new Date(error.until).toISOString();
      else if (capacity) job.notBefore = new Date(Date.now() + 30000).toISOString();
      else if (!abort.signal.aborted) this.engine.failJob(job, error);
    } finally {
      if (
        job.role === 'reviewer' ||
        (job.kind === 'plan' && !isTicket(store.getTask(job.taskId)))
      ) {
        const task = store.getTask(job.taskId);
        if (task.groupId && task.ref.provider === 'arcadia' && task.arcWorkspaces?.reviewer) {
          try {
            await this.workspaces.releaseArc(task, 'reviewer');
            const latest = store.getTask(task.id);
            latest.arcWorkspaces = task.arcWorkspaces;
            latest.reviewerWorktree = undefined;
            store.saveTask(latest);
          } catch (error) {
            store.event(
              task.id,
              'reviewer.workspace_preserved',
              { error: redact(String(error)) },
              job.id,
            );
          }
        }
      }
      if (!completionSaved) {
        job.finishedAt = now();
        store.transaction(() => {
          store.saveJob(job);
          store.event(
            job.taskId,
            `job.${job.status}`,
            {
              kind: job.kind,
              error: job.error,
              reviewClaimId: job.reviewClaimId,
              ...(job.kind === 'review' && job.status === 'queued' && !feedbackAdmissionStarted
                ? { beforeFeedbackAdmission: true }
                : {}),
            },
            job.id,
          );
        });
      }
      this.readingBeforeStart.delete(job.taskId);
      this.active.delete(job.taskId);
      this.runningJobs.delete(job.taskId);
      this.finalizing.delete(job.id);
    }
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    // Let a read-only admission finish and park its original job. A later
    // phase may already have written files, started an agent or sent a result.
    for (const [id, abort] of this.active) {
      if (this.readingBeforeStart.has(id)) continue;
      const job = this.runningJobs.get(id);
      if (job?.preparingCIFix && (await this.engine.preserveUnstartedCIFix(job))) {
        this.active.get(id)?.abort();
        continue;
      }
      await this.engine.interruptTask(
        id,
        'The service stopped during this run. Inspect the saved work and resume or retry.',
        'service.interrupted',
        job,
      );
      abort.abort();
    }
    await this.tickDone;
    await Promise.allSettled([...this.pendingRuns]);
  }
}
