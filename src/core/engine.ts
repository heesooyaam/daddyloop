import {
  codexQuotaFailure,
  quotaExhausted,
  quotaWaitReason,
  type CodexQuota,
} from './agent-quota.js';
import { findingVersion } from './review-decisions.js';
import {
  coverageBlocker,
  latestCoverageGap,
  recordCoverageGap,
  requiredDigest,
  reviewCoverage,
} from './review-coverage.js';
import { sameTicketRequirements } from './ticket-workflow.js';
import { attestReviewLesson, savePublishedLesson } from './review-lessons.js';
import {
  cancelledReviewPlan,
  ciFixReason,
  feedbackFingerprint,
  publishedFixFeedback,
  publishedFeedbackForFingerprint,
  conflictReviewHandle,
  legacyConflictFeedback,
  recordedRecheckPublication,
  canResumeInterruptedReviewWait,
  profileGenerationContinues,
  sessionPauseRestored,
  legacyRemovalIds,
  legacySavedFixReceipt,
  restoreFeedbackRecheck,
  reviewTarget,
  historicalPublicationChangeKey,
  identifyPublishedFeedback,
  readHistoricalPublication,
  repeatedReviewFindings,
  completedArchitectPlan,
} from './review-recovery.js';
import { effectiveInstructions, nativeReviewInstruction } from './instructions.js';
import {
  nextPrAction,
  needsReviewChecks,
  needsFeedbackRecheck,
  feedbackRecheckReason,
  targetDivergenceRecheckReason,
  conflictTimeoutRetryReason,
  unconfirmedFix,
  completionGate,
  hasReleasedReview,
  sameOpenTarget,
  sameReviewTarget,
  sameMergedRevision,
  samePullRequestTarget,
  staleConflictPreparation,
  confirmedAutoMergeConflict,
  blocksIndependentReviewForConflict,
  canVerifyMerge,
  type PrAction,
  type PrEvidence,
} from './pr-routing.js';
import {
  canWaiveChecks,
  taskReference,
  canResumeAfterReviewLimit,
  reviewLimitReason,
  repeatedArchitectureReason,
  disputedFindings,
  draftInspectionRequired,
  draftSyncPending,
  mergedChecksWaiting,
  mergedChecksMissing,
} from './task-activity.js';
import { saveWorkerSlots, workerSlots } from './worker-pool.js';
import { GitHubRetryError, legacyQuotaRead } from '../providers/github-quota.js';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import { Store } from './store.js';
import { assertReviewNotDismissed, reviewFindingDigest } from './review-evidence.js';
import {
  Broker,
  draftFingerprint,
  isReviewWrite,
  markedDraftFingerprint,
  type PublishedFindingObserver,
} from './broker.js';
import { autoMergeEnabled, autoMergeRequested, pendingMerge } from './auto-merge.js';
import {
  AppError,
  assertTaskVersion,
  type ExpectedTask,
  requestsHumanInput,
  prRef,
  isTicket,
  type AgentProfiles,
  type AgentProfile,
  type Revision,
  type ReviewGroup,
  type ReviewHandle,
  type ReviewComment,
  type ReviewRecovery,
  type ReviewSnapshot,
  type TicketSource,
  type TicketRef,
  type PRTask,
  type PullRequest,
  defaultPolicy,
  now,
  sameRevision,
  sameAgentProfile,
  revisionOf,
  type Task,
  type PRRef,
  type State,
  type Policy,
  type Job,
  type FixSave,
  type AgentResult,
  type Workspace,
  type WorkerRequest,
} from './types.js';
import { tag, type ReviewProvider } from '../providers/provider.js';
import { matchesRecordedReplyText, redact, redactEvent } from './security.js';
import { resultSchema } from '../runtime/agent.js';
import { inheritedProfiles } from './agents.js';

const isDraftStartRetry = (error: unknown) =>
  error instanceof GitHubRetryError ||
  (error instanceof AppError &&
    /^(?:provider_(?:408|429|5[0-9]{2}|unreachable|shape)|draft_creation_race|draft_create_unconfirmed|draft_revision_changed|draft_lookup_pending|ambiguous_write)$/.test(
      error.code,
    ));

const conflictFeedbackChanged =
  'The PR or published review changed. Inspect the current evidence before resuming the preserved conflict repair.';
const quotaReviewChanged = 'The PR or review changed after Codex quota recovered.';
const interruptedSubmission =
  'PR submission was interrupted. Submit again to reconcile its native result before retrying.';
const reviewRetryInstruction =
  'Continue the interrupted review. Re-read the native draft and previous decisions; do not recreate deleted comments.';
const clarifiedReviewPrefix =
  reviewRetryInstruction +
  '\nClarification from the session coordinator; verify it against the task: ';
const resumedProviderState = 'Resumed by the user; current provider state will be reconciled';
const mismatchedDraftRevision = 'Review points to a different revision';
const staleNativeDraft =
  'PR changed while a draft existed. Inspect or discard the stale native draft before starting the next review.';
const oldReviewStartLimit = 'Review round limit reached';
const oldPublishedReviewLimit =
  'Review round limit reached; inspect the remaining published findings';

const noFixChanges =
  'Author made no code changes; independent verification of the decisions is next';

function matchesRecoveryPublication(
  snapshot: ReviewSnapshot | undefined,
  recovery: ReviewRecovery,
) {
  return (
    snapshot?.status === 'published' &&
    sameRevision(snapshot.revision, recovery.revision) &&
    feedbackFingerprint(snapshot) === recovery.fingerprint
  );
}

function confirmationDeadline() {
  // Allow several scheduler polls for the host's PR API to catch up with Git.
  return new Date(Date.now() + 120_000).toISOString();
}

interface ConflictChecks {
  runId: string;
  summary: string;
  actionId: string;
}

const interruptedByRestart =
  'Server restarted during this run. Its external effects must be reconciled before retry.';
function restartInterrupted(task: Task, job: Job) {
  return (
    job.status === 'failed' &&
    job.generation + 1 === task.generation &&
    job.error === interruptedByRestart &&
    task.reason === interruptedByRestart
  );
}
export function confirmedSupersededDraft(task: Task) {
  return (
    task.ref.provider === 'github' &&
    task.state === 'needs_input' &&
    !!task.review &&
    !!task.pendingAuthorHead &&
    task.pendingAuthorHead === task.revision?.head &&
    task.review.revision.head !== task.pendingAuthorHead &&
    task.reason ===
      `Saved fix ${task.pendingAuthorHead} is on the PR. Inspect the earlier draft review ${task.review.id} before starting another review.`
  );
}

function savedFixToSubmit(task: Task) {
  const head = task.pendingAuthorHead;
  return task.revision && head && task.revision.head !== head ? head : undefined;
}
type FindingEvidence = Pick<
  Job,
  | 'kind'
  | 'publishedFindingReview'
  | 'publishedFindingReviews'
  | 'reviewFindingIds'
  | 'findingVersions'
  | 'mergeFindingVersions'
  | 'mergeFindingReview'
>;

type RecheckAdmission = { review: ReviewHandle; comments: ReviewComment[]; recheckEventId: number };

export class Engine {
  readonly broker: Broker;
  codexQuota?: CodexQuota;
  private locks = new Map<string, Promise<unknown>>();
  readFixSave?: (task: Task, save: FixSave) => Promise<string>;
  onCancel: (id: string) => void = () => {};
  constructor(
    readonly store: Store,
    readonly provider: (ref: PRRef) => ReviewProvider,
    defaults?: AgentProfiles,
  ) {
    this.broker = new Broker(
      store,
      (ref) => this.provider(ref),
      async (task, observed) => {
        const current = store.getTask(task.id);
        if (
          isDeepStrictEqual(task.ref, current.ref) &&
          sameReviewTarget(task.pr, observed) &&
          task.pr?.head === observed.head
        )
          await this.conflictingObservedMerge(current, observed, true);
      },
      (task) => this.hasObservedMerge(task),
    );
    if (!store.setting('agents.defaults'))
      store.setSetting('agents.defaults', defaults ?? inheritedProfiles());
  }
  async lock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    this.locks.set(id, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(id) === next) this.locks.delete(id);
    }
  }
  async create(input: {
    ref: PRRef;
    requirements: string;
    repoPath: string;
    title?: string;
    kind?: 'plan' | 'code';
    policy?: Partial<Policy>;
    planTaskId?: string;
    authorThreadId?: string;
    agents?: AgentProfiles;
    groupId?: string;
    workspaceId?: string;
    scope?: string;
    workspaceIsolation?: Workspace['copyMode'];
    createdByAction?: string;
    groupGeneration?: number;
  }) {
    const pr = await this.provider(input.ref).getPR(input.ref);
    if (pr.state !== 'open')
      throw new AppError('pr_closed', 'Only open pull requests can be attached');
    if (this.store.tasks().some((t) => t.ref.url === input.ref.url && t.state !== 'complete'))
      throw new AppError('already_attached', 'This PR is already attached to an active task');
    if (
      input.authorThreadId &&
      this.store
        .tasks()
        .some(
          (t) =>
            t.authorThreadId === input.authorThreadId ||
            t.reviewerThreadId === input.authorThreadId,
        )
    )
      throw new AppError('thread_in_use', 'This agent context is already assigned to another task');
    const group = input.groupId ? this.store.getGroup(input.groupId) : undefined;
    if (group?.deletedAt || group?.deletion)
      throw new AppError('session_deleting', 'This session is being deleted');
    if (group && input.groupGeneration !== undefined && group.generation !== input.groupGeneration)
      throw new AppError(
        'stale_daddy',
        'The daddy session changed while the pull request was being attached',
      );
    const task: PRTask = {
      id: randomUUID(),
      title: input.title || pr.title,
      requirements: input.requirements,
      kind: input.kind ?? 'code',
      ref: input.ref,
      repoPath: input.repoPath,
      state: 'queued',
      reason: 'Ready for independent review',
      policy: { ...defaultPolicy, ...input.policy },
      generation: 1,
      contextVersion: 1,
      round: 0,
      noProgress: 0,
      summary: '',
      createdAt: now(),
      updatedAt: now(),
      pr,
      revision: revisionOf(pr),
      authorThreadId: input.authorThreadId,
      planTaskId: input.planTaskId,
      groupId: group?.id,
      workspaceId: input.workspaceId ?? group?.workspaceId,
      scope: input.scope,
      workspaceIsolation: input.workspaceIsolation ?? group?.workspace?.copyMode,
      createdByAction: input.createdByAction,
      agents: {
        ...this.defaultAgents(),
        ...(group?.worker ? { worker: group.worker } : {}),
        ...input.agents,
        ...(group ? { daddy: group.daddy } : {}),
      },
      workerRequest: group?.orchestrated ? { profile: input.agents?.worker } : undefined,
    };
    if (input.planTaskId) {
      const plan = this.store.getTask(input.planTaskId);
      if (plan.kind !== 'plan' || plan.state !== 'complete' || !plan.approvedAt || !plan.revision)
        throw new AppError(
          'plan_unapproved',
          'The linked plan must be reviewed and approved first',
        );
      if (!plan.planDocuments?.length)
        throw new AppError(
          'plan_content_missing',
          'The approved plan has no saved Markdown documents',
        );
      task.approvedPlan = {
        taskId: plan.id,
        head: plan.revision.head,
        contextVersion: plan.contextVersion,
        requirements: plan.requirements,
        documents: plan.planDocuments,
      };
    }
    this.store.transaction(() => {
      if (group && !group.rootTaskId) {
        group.rootTaskId = task.id;
        this.store.saveGroup(group);
      }
      this.store.saveTask(task);
      this.store.event(task.id, 'task.created', {
        kind: task.kind,
        ref: prRef(task),
        policy: task.policy,
      });
    });
    return task;
  }
  private state(
    task: Task,
    state: State,
    reason: string,
    request?: Job,
    reviewDispute?: 'daddy',
    preservedRequest?: Task['inputRequest'],
  ) {
    task.inputRequest = request
      ? { runId: request.id, role: request.role, generation: task.generation, reviewDispute }
      : preservedRequest;
    const previousState = task.state;
    task.state = state;
    task.reason = reason;
    this.store.saveTask(task);
    this.store.event(
      task.id,
      'task.state',
      {
        state,
        previousState,
        reason,
        generation: task.generation,
        head: task.revision?.head,
        inputRunId: task.inputRequest?.runId,
        ...(reviewDispute && { reviewDispute }),
      },
      request?.id,
    );
  }
  private matchesReviewLimitRevision(task: Task, pr: PullRequest, revision: Revision) {
    return (
      sameOpenTarget(task.pr, pr) && sameReviewTarget(task.pr, pr) && sameRevision(revision, pr)
    );
  }
  private async holdMovedReviewLimit(
    task: Task,
    pr: PullRequest,
    provider: ReviewProvider,
    check?: () => void,
  ) {
    const handle = task.review;
    let snapshot: ReviewSnapshot | undefined;
    if (handle) {
      try {
        snapshot = await this.broker.readObservedReview(task, handle, task.snapshot, provider);
      } catch (error) {
        if (!isDraftStartRetry(error)) throw error;
      }
    }
    check?.();
    this.store.transaction(() => {
      if (task.reviewLimitResume) task.round = task.reviewLimitResume.previousRound;
      const publication =
        handle &&
        snapshot?.status === 'published' &&
        snapshot.authorId === handle.authorId &&
        sameRevision(snapshot.revision, handle.revision)
          ? snapshot
          : undefined;
      const sameTarget = sameReviewTarget(task.pr, pr);
      const confirmedMissing =
        handle &&
        snapshot?.status === 'missing' &&
        !snapshot.dismissed &&
        !provider.reviewAccount &&
        !this.broker.reviewBlocksReplacement(task, handle, snapshot);
      // Older attachments can have a durable publication receipt before the
      // comment list is available. Preserve the source ID for the new round.
      const confirmedLegacySource =
        handle &&
        sameTarget &&
        handle.revision.head === pr.head &&
        !this.broker.hasReviewObservation(task, handle) &&
        snapshot?.status === 'partial' &&
        !this.broker.reviewBlocksReplacement(task, handle, snapshot);
      if (handle && !confirmedMissing && !confirmedLegacySource && (!publication || !sameTarget)) {
        this.store.cancelJobs(task.id);
        // Keep the attachment and the last confirmed snapshot through a missing read.
        if (snapshot && snapshot.status !== 'missing' && !snapshot.readUnavailable)
          task.snapshot = snapshot;
        if (task.reviewLimitResume) this.state(task, 'needs_input', draftInspectionRequired);
        else this.store.saveTask(task);
        return;
      }
      delete task.reviewLimitResume;
      this.invalidate(task, pr);
      if (handle && publication) {
        if (handle.revision.head === pr.head)
          this.archivePublishedReview(task, handle, publication);
        else this.store.setSetting('review.archive:' + task.id + ':' + handle.id, publication);
      } else if (handle && confirmedLegacySource) this.rememberPublishedSource(task, handle);
      task.resumeState = 'queued';
      this.state(task, 'paused', reviewLimitReason);
    });
    return task;
  }
  async review(id: string, retry = false, clarification?: string, requireClarification = false) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id);
      let entryGeneration = task.generation;
      const entryGroupGeneration = task.groupId
        ? this.store.getGroup(task.groupId).generation
        : undefined;
      if (task.reviewLimitResume && task.reason === draftInspectionRequired) return task;
      const session = task.groupId ? this.store.getGroup(task.groupId) : undefined;
      if (session?.daddyState === 'paused' || session?.daddyState === 'archived') return task;
      if (this.store.busy(id))
        throw new AppError('task_busy', 'Wait for the active session or pause it first');
      if (task.state === 'paused')
        throw new AppError('task_paused', 'Resume this task before starting a review');
      if (this.quotaStoppedJob(task) || this.reviewWaitingForResources(task)) return task;
      if (task.draftStart && !this.currentReviewStart(task)) return task;
      if (task.partialReview && task.state === 'awaiting_publication')
        throw new AppError('publication_pending', 'The recorded findings are being published.');
      if (
        requireClarification &&
        !clarification?.trim() &&
        this.coordinationBlocker(task)?.question
      )
        throw new AppError(
          'review_clarification_required',
          'Read the actual question in read_task.blocker and supply the clarification before repeating this review.',
        );
      if (this.ciFixQuestionRunId(task))
        throw new AppError(
          'fix_clarification_required',
          'Send the answer to the CI worker before retrying.',
        );
      if (isTicket(task)) {
        if (
          !sameRevision(task.workerReport?.revision, task.revision) ||
          !(task.state === 'queued' || (retry && task.state === 'needs_input'))
        )
          throw new AppError(
            'report_not_ready',
            'Wait for a worker report on the current task revision before reviewing',
          );
        this.store.transaction(() => this.queueReportReview(task));
        return task;
      }
      const fixPending =
        task.fixSave ||
        (task.pendingFix && task.pendingAuthorHead !== task.revision?.head) ||
        task.state === 'awaiting_push';
      if (fixPending && (!retry || task.fixSave))
        throw new AppError('fix_pending', this.fixPendingReason(task));
      const provider = this.provider(prRef(task));
      const explicitRetry = retry;
      if (task.state === 'awaiting_review_checks' && task.review && !task.reviewAdmission)
        retry = true;
      this.discardStoppedPublicationRequest(task);
      const pendingVerification = task.mergeVerificationRequest;
      if (
        !explicitRetry &&
        Math.max(task.draftStart?.retryAt ?? 0, pendingVerification?.retryAt ?? 0) > Date.now()
      )
        return task;
      if (pendingVerification?.kind === 'resume') return this.resumeMergeVerification(task);
      clarification ??= pendingVerification?.clarification;
      const answeredReviewQuestion =
        requireClarification &&
        !!clarification?.trim() &&
        !!this.coordinationBlocker(task)?.question;
      if (answeredReviewQuestion) this.rememberClarification(task, clarification!);

      const heldMerge = this.heldMergeReviewId(task);
      const attached = this.attachedMergeReview(task);
      const retryRequest =
        retry &&
        (task.draftStart ||
          pendingVerification ||
          task.reviewAdmission ||
          attached ||
          heldMerge ||
          task.mergeVerificationActive ||
          (answeredReviewQuestion && task.ref.provider === 'github'));
      const pendingRequest =
        task.draftStart?.mergeVerificationRequested ?? pendingVerification?.kind;
      const request =
        explicitRetry && retryRequest
          ? 'retry'
          : (pendingRequest ?? (retryRequest ? 'retry' : undefined));
      if (task.draftStart) {
        if (retry) task.draftStart.retry = true;
        if (clarification !== undefined) task.draftStart.clarification = clarification;
        if (request && explicitRetry) {
          task.draftStart.mergeVerificationRequested = request;
          this.store.saveTask(task);
        }
        return this.startGitHubDraft(task, provider, retry);
      }
      if (
        task.reviewAdmission &&
        !retry &&
        !pendingVerification &&
        task.state !== 'awaiting_review_checks' &&
        !this.heldMergeReviewId(task)
      ) {
        if (task.state !== 'queued')
          throw new AppError('review_exists', 'Retry the original GitHub review.');
        return this.enqueueReview(task, retry, clarification);
      }
      const observed = await this.readReviewRoutingPR(task, provider, request, clarification);
      if (
        !observed ||
        (request &&
          (!this.currentReviewStart(task) ||
            (task.groupId &&
              this.store.getGroup(task.groupId).generation !== entryGroupGeneration)))
      )
        return this.store.getTask(task.id);
      let pr = observed;
      if (
        !(fixPending && pr.state === 'merged' && task.pendingAuthorHead === pr.head) &&
        (await this.reviewRoutingConflict(task, pr, request, clarification))
      )
        return this.store.getTask(task.id);
      if (fixPending && pr.state !== 'merged')
        throw new AppError('fix_pending', this.fixPendingReason(task));
      pr = (await this.retireIncludedFix(task, pr)) ?? pr;
      if (
        task.reviewLimitResume &&
        !this.matchesReviewLimitRevision(task, pr, task.reviewLimitResume.revision)
      )
        return this.holdMovedReviewLimit(task, pr, provider);
      if (pr.state === 'merged' && (retry || heldMerge || pendingVerification))
        return this.queueMergeVerification(
          task,
          pr,
          !!heldMerge && task.state === 'queued',
          clarification,
          request,
        );
      if (pendingVerification && pr.state === 'open' && sameReviewTarget(task.pr, pr)) {
        if (pendingVerification.publicationReviewId) {
          if (!task.reviewFinished || task.review?.id !== pendingVerification.publicationReviewId)
            throw new AppError('draft_changed', draftInspectionRequired);
          if (request === 'retry') {
            task.mergeVerificationRequest = {
              ...pendingVerification,
              kind: 'retry',
              clarification,
            };
          } else delete task.mergeVerificationRequest;
          this.state(task, 'awaiting_publication', 'Continuing delivery of the completed review');
          return task;
        }
        if (request === 'verify') {
          delete task.mergeVerificationRequest;
          this.state(task, 'needs_input', 'The PR is open. Retry the original review to continue.');
          return task;
        }
        retry = true;
      } else if (pendingVerification) {
        throw new AppError('merge_unconfirmed', 'The original merged PR is no longer confirmed');
      }
      if (task.reviewAdmission && pr.state === 'closed')
        throw new AppError('pr_closed', 'The PR is closed');
      if (this.resumingMergeVerification(task) && pr.state !== 'merged')
        throw new AppError('merge_unconfirmed', 'The original merged PR is no longer confirmed');
      if (task.reviewAdmission) {
        const handle = task.review!;
        let native: ReviewSnapshot;
        let publication: Awaited<ReturnType<Engine['readHeldPublication']>> | undefined;
        try {
          native = await this.broker.readReviewObservation(task, handle, task.snapshot, provider);
          if (native.status === 'missing' && !native.authorId)
            throw new AppError(
              'draft_lookup_pending',
              'Waiting for the original GitHub review to become visible.',
            );
          assertReviewNotDismissed(native);
          if (native.status === 'published' && retry)
            publication = await this.readHeldPublication(task, pr, native, request === 'retry');
        } catch (error) {
          const dismissed = error instanceof AppError && error.code === 'draft_dismissed';
          if (!dismissed && !isDraftStartRetry(error)) throw error;
          if (
            !this.currentReviewStart(task) ||
            (task.groupId && this.store.getGroup(task.groupId).generation !== entryGroupGeneration)
          )
            return this.store.getTask(id);
          if (dismissed) {
            this.state(task, 'needs_input', error.message);
            return task;
          }
          if (!retry) return task;
          return this.deferReviewRequest(task, 'retry', error, clarification);
        }
        const latest = this.store.getTask(id);
        if (
          !this.currentReviewStart(task) ||
          (latest.groupId &&
            this.store.getGroup(latest.groupId).generation !== entryGroupGeneration)
        )
          return latest;
        if (!publication) {
          if (!this.initialDraftMatches(task, native, handle.authorId)) {
            task.snapshot = native;
            this.state(task, 'needs_input', draftInspectionRequired);
            return task;
          }
          if (!sameOpenTarget(task.pr, pr) || !sameReviewTarget(task.pr, pr))
            throw new AppError('draft_changed', draftInspectionRequired);
          if (needsReviewChecks(task, pr)) {
            if (clarification?.trim()) this.rememberClarification(task, clarification);
            await this.holdReviewForChecks(task, pr);
            return task;
          }
          return this.enqueueReview(task, retry, clarification, pr);
        }
        const latestPR = publication.pr;
        if (latestPR.state === 'merged')
          return this.verifyMergeAfterLookup(
            task,
            latestPR,
            request,
            clarification,
            entryGroupGeneration,
          );
        if (confirmedAutoMergeConflict(latestPR, autoMergeEnabled(this.store, task))) {
          const action = this.prAction({ ...task, state: 'queued', snapshot: native }, latestPR);
          if (action.kind === 'repair') {
            this.store.setSetting('review.archive:' + task.id + ':' + handle.id, native);
            await this.applyRepair(task, latestPR, action, { snapshot: native, clarification });
          }
          return task;
        }
        if (this.prAction(task, latestPR).kind === 'confirm-merge') return task;
        const blockedByCI = needsReviewChecks(task, latestPR);
        if (
          blockedByCI ||
          (task.reviewRoundLimit !== undefined && task.round >= task.reviewRoundLimit)
        ) {
          task.mergeVerificationRequest = { kind: 'retry', clarification, retryAt: 0, delay: 7500 };
          task.snapshot = native;
          if (this.pauseAtReviewRoundLimit(task)) return task;
          if (clarification?.trim()) this.rememberClarification(task, clarification);
          task.revision = revisionOf(latestPR);
          await this.holdReviewForChecks(task, latestPR);
          return task;
        }
        this.store.transaction(() => {
          this.store.setSetting('review.archive:' + task.id + ':' + handle.id, native);
          this.invalidate(task, latestPR);
          this.setFeedback(task, native, handle);
          task.round++;
          this.prepareGitHubDraft(task, latestPR, retry, clarification, handle);
        });
        return this.startGitHubDraft(task, provider);
      }
      if (confirmedSupersededDraft(task)) {
        if (pr.head !== task.pendingAuthorHead || !sameOpenTarget(task.pr, pr)) {
          this.holdSavedFix(task, pr);
          return task;
        }
        try {
          const retired = await this.retireSupersededDraft(task, provider, 'saved-head');
          if (!retired) return task;
          if (retired !== true)
            this.setFeedback(
              task,
              await this.broker.readCurrentReview(task, [], provider),
              task.review,
            );
        } catch (error) {
          if (!(error instanceof AppError) || error.code !== 'feedback_unconfirmed') throw error;
          // Keep the saved head and the earlier review attached for the next reconciliation.
          return task;
        }
        this.invalidate(task, pr);
        task.pendingFix = undefined;
      }
      if (task.pendingFix && (!sameRevision(task.revision, pr) || !sameOpenTarget(task.pr, pr))) {
        await this.checkSavedFix(task, pr);
        return task;
      }
      if (pr.state !== 'open') throw new AppError('pr_closed', 'The PR is closed');
      const publicationRetry =
        explicitRetry && task.ref.provider === 'github' ? { clarification } : undefined;
      if (await this.advancePublishedReview(task, pr, undefined, publicationRetry))
        return this.store.getTask(id);
      const action = this.prAction(task, pr);
      if (action.kind === 'publish-review')
        throw new AppError('publication_pending', 'The recorded review is being published.');
      if (
        action.kind === 'confirm-merge' ||
        action.kind === 'confirm-fix' ||
        action.kind === 'continue-repair'
      )
        return task;
      if (action.kind === 'target-changed' || action.kind === 'inspect-repair')
        throw new AppError(
          'stale_revision',
          'The PR branches changed. Inspect the task before restarting review.',
        );
      if (action.kind === 'repair') {
        await this.applyRepair(task, pr, action, { clarification });
        return task;
      }
      if (
        task.review &&
        sameRevision(task.revision, pr) &&
        !sameRevision(task.review.revision, pr)
      ) {
        if (retry && (await this.resumeReviewAfterResourcePause(task, pr, clarification)))
          return task;
        const previous = await this.broker.readObservedReview(
          task,
          task.review,
          task.snapshot,
          provider,
        );
        if (
          previous.status === 'partial' &&
          previous.readUnavailable &&
          this.broker.recordedFindings(task, task.review).publicationConfirmed
        ) {
          this.state(task, 'needs_input', draftInspectionRequired);
          return task;
        }
        if (this.broker.reviewBlocksReplacement(task, task.review, previous))
          throw new AppError(
            'stale_draft',
            `Inspect the earlier draft review ${task.review.id} before reviewing ${pr.head}.`,
          );
        this.invalidate(task, pr);
      }
      if (
        retry &&
        attached &&
        task.review?.id === attached.id &&
        attached.revision.head === pr.head
      ) {
        const original = await this.readReviewRouting(task, request, clarification, async () => {
          const snapshot = await this.broker.readAttachedReview(
            task,
            attached,
            task.snapshot,
            provider,
          );
          if (snapshot.readUnavailable)
            throw new AppError(
              'draft_lookup_pending',
              'Waiting for the original GitHub review to become visible.',
            );
          if (!sameReviewTarget(task.pr, pr))
            throw new AppError('draft_changed', draftInspectionRequired);
          if (
            snapshot.status === 'published' &&
            !(await this.publicationRevisionApplies(task, attached.revision, pr))
          )
            return { snapshot };
          return { snapshot, pr: await this.recheckReviewPR(task, pr, request === 'retry') };
        });
        const latest = this.store.getTask(id);
        if (
          !original ||
          latest.generation !== entryGeneration ||
          !this.currentReviewStart(latest) ||
          (latest.groupId &&
            this.store.getGroup(latest.groupId).generation !== entryGroupGeneration)
        )
          return latest;
        if (!original.pr) {
          this.state(task, 'needs_input', draftInspectionRequired);
          return task;
        }
        pr = original.pr;
        if (pr.state === 'merged')
          return this.verifyMergeAfterLookup(
            task,
            pr,
            request,
            clarification,
            entryGroupGeneration,
          );
        if (original.snapshot.status === 'published') {
          this.handOffPublishedReview(task, pr, attached, original.snapshot, clarification, retry);
          entryGeneration = task.generation;
        }
      }
      const changed = !sameRevision(task.revision, pr);
      if (
        changed &&
        task.ref.provider === 'github' &&
        task.review &&
        task.snapshot?.status !== 'published'
      ) {
        await this.changeReviewRevision(task, pr, retry ? clarification : undefined);
        return task;
      }
      if (changed) {
        if (await this.movePublishedReview(task, pr, clarification)) {
          if (task.review) return task;
          pr = task.pr!;
          entryGeneration = task.generation;
        } else this.invalidate(task, pr);
      }
      if (retry && task.review && task.review.id !== attached?.id) {
        const handle = task.review;
        const snapshot = await this.broker.readAttachedReview(
          task,
          handle,
          task.snapshot,
          provider,
        );
        if (snapshot.status === 'published' || snapshot.status === 'missing') {
          this.store.transaction(() => {
            if (snapshot.status === 'published') this.setFeedback(task, snapshot, handle);
            this.invalidate(task, pr);
            this.store.saveTask(task);
          });
          entryGeneration = task.generation;
        }
      }
      if (task.review && !retry && !changed)
        throw new AppError(
          'review_exists',
          'This revision already has a review. Discuss it or use retry to continue an interrupted run.',
        );
      task.pr = pr;
      task.revision = revisionOf(pr);
      if (needsReviewChecks(task, pr)) {
        if (clarification?.trim()) this.rememberClarification(task, clarification);
        await this.holdReviewForChecks(task, pr);
        return task;
      }
      if (!task.review && !task.draftStart) {
        if (this.pauseAtReviewRoundLimit(task)) return task;
        task.round++;
      }
      if (!task.review && task.ref.provider === 'github') {
        const latest = this.store.getTask(id);
        if (
          latest.generation !== entryGeneration ||
          !this.currentReviewStart(latest) ||
          (latest.groupId &&
            this.store.getGroup(latest.groupId).generation !== entryGroupGeneration)
        )
          return latest;
        this.prepareGitHubDraft(task, pr, retry, clarification);
        return this.startGitHubDraft(task, provider);
      }
      await this.broker.ensureReview(task);
      return this.enqueueReview(task, retry, clarification);
    });
  }

  private pauseAtReviewRoundLimit(task: Task) {
    if (task.reviewRoundLimit === undefined || task.round < task.reviewRoundLimit) return false;
    task.resumeState = 'queued';
    this.store.transaction(() => {
      this.state(task, 'paused', reviewLimitReason);
      this.store.event(task.id, 'review.limit_reached', {
        limit: task.reviewRoundLimit,
        round: task.round,
      });
    });
    return true;
  }

  private rememberPublishedSource(task: Task, previousPublishedReview: ReviewHandle) {
    const earlier = task.previousPublishedReview;
    if (
      earlier &&
      earlier.id !== previousPublishedReview.id &&
      earlier.revision.head === previousPublishedReview.revision.head
    ) {
      task.earlierPublishedReviews = [
        ...(task.earlierPublishedReviews ?? []).filter((review) => review.id !== earlier.id),
        earlier,
      ];
    }
    task.previousPublishedReview = previousPublishedReview;
  }

  private prepareGitHubDraft(
    task: Task,
    pr: PullRequest,
    retry: boolean,
    clarification?: string,
    previousPublishedReview?: ReviewHandle,
  ) {
    const { branch, targetBranch, cloneUrl, targetCloneUrl } = pr;
    const archived = this.archivedReviewSource(task);
    const source = previousPublishedReview ?? archived;
    if (source) this.rememberPublishedSource(task, source);
    if (archived && source?.id === archived.id) delete task.mergeVerificationRequest;
    task.draftStart = {
      marker: `daddyloop:${task.id}:${task.generation}:${task.round}`,
      ref: prRef(task),
      target: { branch, targetBranch, cloneUrl, targetCloneUrl },
      revision: revisionOf(pr),
      retry,
      clarification,
      previousPublishedReview: source,
    };
    if (task.pendingAuthorHead === pr.head) task.pendingFix = undefined;
    this.state(task, 'queued', 'Preparing the GitHub review draft');
  }

  private enqueueReview(task: Task, retry: boolean, clarification?: string, pr = task.pr!) {
    this.store.transaction(() => {
      const parked =
        task.reviewAfterChecks ??
        (task.reviewChecksJob ? this.store.job(task.reviewChecksJob) : undefined);
      delete task.ciRepairRevision;
      delete task.draftStart;
      delete task.mergeVerificationRequest;
      task.reviewFinished = false;
      task.pendingFix = undefined;
      if (clarification?.trim()) this.rememberClarification(task, clarification);
      const input =
        clarification?.trim() && retry
          ? clarifiedReviewPrefix + clarification.trim()
          : parked
            ? parked.input
            : retry
              ? reviewRetryInstruction
              : nativeReviewInstruction(task);
      this.queueNativeReview(task, pr, `Independent review, round ${task.round}`, {
        input,
        freshContextRetry: parked ? parked.freshContextRetry : undefined,
        timeoutRetry: parked ? parked.timeoutRetry : undefined,
        instructions: parked?.instructions,
        useCurrentInstructions: task.reviewAfterChecks?.useCurrentInstructions,
        admittedPR: parked?.admittedPR,
        quotaReview: parked?.quotaReview,
        quotaStoppedAt: parked?.quotaStoppedAt,
        firstAttemptId: parked?.firstAttemptId,
      });
    });
    return task;
  }

  // Admission runs again for review jobs restored from a pause or queued before CI changed.
  async deferQueuedReview(job: Job, pr: PullRequest, afterFeedback = false) {
    return this.lock(job.taskId, async () => {
      const task = this.store.getTask(job.taskId);
      if (task.generation !== job.generation || task.state === 'paused') return true;
      const approval = task.reviewLimitResume;
      if (approval && !this.matchesReviewLimitRevision(task, pr, approval.revision)) {
        await this.holdMovedReviewLimit(task, pr, this.provider(prRef(task)));
        return true;
      }
      if (!sameOpenTarget(task.pr, pr) || task.revision?.head !== pr.head) return false;
      restoreFeedbackRecheck(this.store, task);
      if (
        this.blocksReviewForConflict(task, pr) &&
        (await this.stageReviewFindings(
          task,
          job,
          {
            status: 'incomplete',
            checkedHead: pr.head,
            summary: 'GitHub reported a merge conflict before independent review could start.',
          },
          pr,
        ))
      ) {
        job.errorCode = 'review_admission_changed';
        return true;
      }
      const confirmed = afterFeedback ? this.confirmedRecheckAdmission(task, job) : undefined;
      return this.deferReviewForChecks(task, job, pr, !afterFeedback, confirmed);
    });
  }
  private deferReviewForChecks(
    task: Task,
    job: Job,
    pr: PullRequest,
    beforeFeedback = false,
    confirmed?: { review: ReviewHandle; comments: ReviewComment[]; recheckEventId: number },
    onCacheWrite?: () => void,
  ) {
    if (!needsReviewChecks(task, pr)) return false;
    this.store.transaction(() => {
      onCacheWrite?.();
      if (sameRevision(task.revision, pr)) task.pr = pr;
      task.reviewAfterChecks = {
        input: job.input,
        freshContextRetry: job.freshContextRetry,
        timeoutRetry: job.timeoutRetry,
        instructions: job.instructions,
        admittedPR: job.admittedPR,
        quotaReview: job.quotaReview,
        quotaStoppedAt: job.quotaStoppedAt,
        firstAttemptId: job.firstAttemptId,
      };
      if (beforeFeedback && needsFeedbackRecheck(task, pr))
        this.store.event(
          task.id,
          'review.checks_before_feedback',
          {
            generation: task.generation,
            target: reviewTarget(task),
          },
          job.id,
        );
      if (confirmed)
        this.store.event(
          task.id,
          'review.checks_after_feedback',
          {
            generation: task.generation,
            target: reviewTarget(task),
            selectionVerified: true,
            publicationEvidence: true,
            ...confirmed,
          },
          job.id,
        );
      this.parkForCI(task, job);
    });
    return true;
  }
  async admitConfirmedReview(job: Job) {
    return this.lock(job.taskId, async () => {
      const task = this.store.getTask(job.taskId);
      if (task.generation !== job.generation || task.state === 'paused') return false;
      const approval = task.reviewLimitResume;
      if (!approval) return true;
      const provider = this.provider(prRef(task));
      const pr = await this.broker.readReviewPR(task, provider);
      if (!this.matchesReviewLimitRevision(task, pr, approval.revision)) {
        await this.holdMovedReviewLimit(task, pr, provider);
        return false;
      }
      if (this.deferReviewForChecks(task, job, pr, true)) return false;
      delete task.reviewLimitResume;
      this.store.saveTask(task);
      return true;
    });
  }
  async admitCIFix(
    job: Job,
    observed?: PullRequest | { error: unknown },
    advancedBase = false,
  ): Promise<PullRequest | undefined> {
    return this.lock(job.taskId, async () => {
      const task = this.store.getTask(job.taskId);
      if (task.generation !== job.generation || task.state !== 'fixing' || !task.ciRepairRevision)
        return;
      const sessionAllowsStart = () => {
        const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
        if (!group) return true;
        if (
          group.generation !== job.groupGeneration ||
          group.deletion ||
          group.deletedAt ||
          group.daddyState === 'paused' ||
          group.daddyState === 'archived'
        )
          return false;
        if (group.daddyState !== 'needs_input') return true;
        // Record the decision under the task lock before returning to Worker.
        job.status = 'queued';
        delete job.startedAt;
        this.store.saveJob(job);
        return false;
      };
      if (!sessionAllowsStart()) return;
      const provider = this.provider(prRef(task));
      let pr: PullRequest;
      try {
        if (observed && 'error' in observed) throw observed.error;
        pr = observed ?? (await this.broker.readReviewPR(task, provider));
      } catch (error) {
        if (!sessionAllowsStart()) return;
        throw error;
      }
      if (!sessionAllowsStart()) return;
      if (pr.state === 'open' && this.hasObservedMerge(task)) {
        this.parkForCI(task, job);
        return;
      }
      const mergedDuringRetry =
        sameRevision(task.ciRepairRevision, task.revision) &&
        pr.state === 'merged' &&
        this.followsMergeDuringReviewRetry(task) &&
        task.revision?.head === pr.head &&
        sameReviewTarget(task.pr, pr);
      if (
        !mergedDuringRetry &&
        (((!advancedBase || task.reviewLimitResume) && !sameRevision(task.ciRepairRevision, pr)) ||
          !sameOpenTarget(task.pr, pr))
      ) {
        if (task.reviewLimitResume) await this.holdMovedReviewLimit(task, pr, provider);
        else
          this.state(
            task,
            'needs_input',
            'The PR changed before fixing CI. Check the current revision.',
          );
        return;
      }
      // If an attempt may already have changed the author copy, let it reconcile that work.
      const family = job.firstAttemptId
        ? this.store
            .jobs(task.id)
            .filter(
              (prior) =>
                prior.id !== job.id &&
                (prior.id === job.firstAttemptId || prior.firstAttemptId === job.firstAttemptId),
            )
        : undefined;
      const mayHaveRun =
        job.agentDispatched ||
        (family &&
          (!family.length ||
            family.some(
              (prior) => prior.agentDispatched ?? !!(prior.firstStartedAt || prior.startedAt),
            )));
      if (
        !mergedDuringRetry &&
        ((pr.checks === 'failing' && needsReviewChecks(task, pr)) || mayHaveRun)
      ) {
        if (!advancedBase) {
          task.pr = pr;
          this.store.saveTask(task);
        }
        return pr;
      }
      this.store.transaction(() => {
        if (!mergedDuringRetry && !advancedBase) task.pr = pr;
        delete task.ciRepairRevision;
        this.parkForCI(task, job);
      });
      return;
    });
  }
  private parkReviewForCI(task: Task, job: Job, pr: PullRequest) {
    this.store.transaction(() => {
      if (sameRevision(task.revision, pr)) task.pr = pr;
      task.reviewAfterChecks = {
        input: job.input,
        freshContextRetry: job.freshContextRetry,
        timeoutRetry: job.timeoutRetry,
      };
      this.parkForCI(task, job);
    });
  }

  private parkForCI(task: Task, job: Job) {
    job.status = 'cancelled';
    job.finishedAt = now();
    job.errorCode = 'review_admission_changed';
    this.store.saveJob(job);
    this.state(task, 'awaiting_review_checks', 'Waiting for CI results before review');
  }
  private hasRefusedDraft(task: Task) {
    const intent = task.draftStart;
    if (!intent) return false;
    const evidence = this.broker.outbox.writeEvidence(task.id, intent.marker);
    return (
      evidence === 'refused' ||
      (evidence === 'not_started' &&
        !!intent.refusedMarker &&
        this.broker.outbox.writeEvidence(task.id, intent.refusedMarker) === 'refused')
    );
  }

  private async holdReviewForChecks(task: Task, pr: PullRequest) {
    restoreFeedbackRecheck(this.store, task);
    task.pr = pr;
    if (task.pendingAuthorHead === pr.head) task.pendingFix = undefined;
    if (
      pr.checks === 'failing' &&
      task.reviewAdmission &&
      !task.reviewLimitResume &&
      task.snapshot?.status !== 'published'
    ) {
      this.state(
        task,
        'needs_input',
        'CI failed while the original GitHub draft was being recovered. The draft is preserved. Resolve the failing checks before retrying review.',
      );
      return;
    }
    const refused = this.hasRefusedDraft(task);
    if (
      pr.checks === 'failing' &&
      !needsFeedbackRecheck(task, pr) &&
      (!task.draftStart || refused) &&
      !sameRevision(task.ciRepairRevision, pr)
    ) {
      let source: { handle: ReviewHandle; snapshot: ReviewSnapshot } | undefined;
      // Release recorded findings through the normal publication path before changing their head.
      if (
        task.review &&
        !task.reviewAdmission &&
        !task.reviewLimitResume &&
        task.ref.provider === 'github'
      ) {
        const snapshot = await this.broker.readAttachedReview(task, task.review, task.snapshot);
        const reviewer = this.store
          .jobs(task.id)
          .filter((j) => j.kind === 'review')
          .at(-1);
        if (
          snapshot.status === 'draft' &&
          reviewer &&
          (snapshot.comments.length ||
            (pr.mergeConflict && !this.draftHasWork(task.review, snapshot))) &&
          (await this.stageReviewFindings(
            task,
            reviewer,
            {
              checkedHead: pr.head,
              status: 'incomplete',
              summary: 'CI failed before independent review could continue.',
            },
            pr,
          ))
        )
          return;
        const retired =
          snapshot.status === 'published'
            ? snapshot
            : await this.retireSupersededDraft(task, this.provider(prRef(task)), 'ci-repair');
        if (!retired) return;
        if (retired !== true) {
          const handle = task.review;
          if (this.broker.hasReviewObservation(task, handle)) {
            const publication = await this.readOriginalPublication(
              task,
              pr,
              handle,
              undefined,
              retired,
            );
            task.pr = publication.pr;
            source = { handle, snapshot: publication.snapshot };
          } else this.setFeedback(task, retired, handle);
        }
        task.review = undefined;
        task.snapshot = undefined;
        task.draftRecheck = undefined;
        delete task.reviewAfterChecks;
      }
      this.store.transaction(() => {
        if (source) {
          this.archivePublishedReview(task, source.handle, source.snapshot);
        }
        if (refused && task.draftStart?.clarification?.trim())
          this.rememberClarification(task, task.draftStart.clarification);
        task.ciRepairRevision = revisionOf(pr);
        task.resumeState = 'fixing';
        this.state(task, 'fixing', ciFixReason);
        this.store.enqueue(
          task,
          'author',
          'fix',
          'Inspect the failing CI checks on the pinned commit, fix the underlying cause and run the affected tests. The service will submit the fix and wait for CI before independent review.',
        );
      });
      return;
    }
    const reason =
      pr.checks === 'missing'
        ? 'Waiting for CI results before review'
        : pr.checks === 'failing' && !needsFeedbackRecheck(task, pr)
          ? 'Waiting for CI to pass after the worker investigated'
          : 'Waiting for CI to finish before review';
    if (task.state !== 'awaiting_review_checks' || task.reason !== reason)
      this.state(task, 'awaiting_review_checks', reason);
    else this.store.saveTask(task);
  }
  private checkDraftStartRef(task: Task) {
    const original = task.draftStart?.ref;
    const ref = prRef(task);
    if (
      original &&
      (original.host !== ref.host ||
        original.repo !== ref.repo ||
        original.number !== ref.number ||
        original.provider !== ref.provider)
    )
      throw new AppError('draft_changed', 'The pull request changed during draft recovery.');
  }

  private async readReviewRoutingPR(
    task: Task,
    provider: ReviewProvider,
    request?: 'verify' | 'retry',
    clarification?: string,
  ) {
    return this.readReviewRouting(task, request, clarification, async () => {
      const pr = await this.broker.readReviewPR(task, provider);
      if (
        task.draftStart?.target &&
        pr.state === 'merged' &&
        !sameReviewTarget(task.draftStart.target, pr)
      )
        throw new AppError('draft_changed', draftInspectionRequired);
      return pr;
    });
  }

  private async verifyMergeAfterLookup(
    task: Task,
    pr: PullRequest,
    request: 'verify' | 'retry' | undefined,
    clarification: string | undefined,
    groupGeneration: number | undefined,
  ) {
    const current = () =>
      this.currentReviewStart(task) &&
      (!task.groupId || this.store.getGroup(task.groupId).generation === groupGeneration);
    if (
      !current() ||
      (await this.reviewRoutingConflict(task, pr, request, clarification)) ||
      !current()
    )
      return this.store.getTask(task.id);
    return this.queueMergeVerification(task, pr, false, clarification, request);
  }

  private async reviewRoutingConflict(
    task: Task,
    pr: PullRequest,
    request?: 'verify' | 'retry',
    clarification?: string,
  ) {
    const conflicts = await this.readReviewRouting(task, request, clarification, () =>
      this.conflictingObservedMerge(task, pr),
    );
    return conflicts !== false;
  }

  private async readReviewRouting<T>(
    task: Task,
    request: 'verify' | 'retry' | undefined,
    clarification: string | undefined,
    read: () => Promise<T>,
  ) {
    const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
    try {
      return await read();
    } catch (error) {
      if (!isDraftStartRetry(error)) throw error;
      if (!request) {
        if (task.state === 'awaiting_review_checks' && task.reviewAdmission) return;
        throw error;
      }
      this.deferReviewRouting(task, request, error, clarification, group?.generation);
    }
  }

  private deferReviewRouting(
    task: Task,
    request: 'verify' | 'retry',
    error: unknown,
    clarification: string | undefined,
    groupGeneration: number | undefined,
  ) {
    if (
      !this.currentReviewStart(task) ||
      (task.groupId && this.store.getGroup(task.groupId).generation !== groupGeneration)
    )
      return;
    if (task.draftStart) {
      const intent = task.draftStart;
      intent.mergeVerificationRequested = request;
      if (clarification !== undefined) intent.clarification = clarification;
      this.deferDraftStart(task, error);
    } else {
      this.deferReviewRequest(task, request, error, clarification);
    }
  }

  private deferReviewRequest(
    task: Task,
    kind: NonNullable<Task['mergeVerificationRequest']>['kind'],
    error: unknown,
    clarification?: string,
  ) {
    this.discardStoppedPublicationRequest(task);
    const saved = task.mergeVerificationRequest;
    const delay = Math.min(300000, (saved?.delay ?? 7500) * 2);
    task.mergeVerificationRequest = {
      ...saved,
      kind,
      clarification: clarification ?? saved?.clarification,
      delay,
      retryAt: Math.max(Date.now() + delay, error instanceof GitHubRetryError ? error.until : 0),
      publicationReviewId:
        task.state === 'awaiting_publication' && task.reviewFinished
          ? task.review?.id
          : saved?.publicationReviewId,
    };
    this.preserveReviewQuestion(task);
    this.state(task, 'queued', 'Waiting to retry GitHub review checks');
    return task;
  }

  private blocksReviewForConflict(task: Task, pr: PullRequest) {
    return blocksIndependentReviewForConflict(task, pr, autoMergeEnabled(this.store, task));
  }

  private async startGitHubDraft(task: Task, provider: ReviewProvider, retry = false) {
    const intent = task.draftStart!;
    const ref = prRef(task);
    const target = intent.target ?? task.pr;
    const groupGeneration = task.groupId ? this.store.getGroup(task.groupId).generation : undefined;
    const current = () =>
      this.currentReviewStart(task) &&
      (!task.groupId || this.store.getGroup(task.groupId).generation === groupGeneration);
    const approval = task.reviewLimitResume;
    const openTarget = (pr: PullRequest) =>
      sameOpenTarget(target, pr) &&
      pr.targetCloneUrl === target?.targetCloneUrl &&
      !this.broker.draftBlocksReview(task, pr);
    const ready = (pr: PullRequest) =>
      openTarget(pr) &&
      (!approval || this.matchesReviewLimitRevision(task, pr, approval.revision)) &&
      !this.blocksReviewForConflict(task, pr);
    try {
      this.checkDraftStartRef(task);
      const source = provider.reviewAccount && this.restoreDraftPublication(task);
      if (source && !task.previousPublishedReview) {
        task.previousPublishedReview = source;
        intent.previousPublishedReview = source;
        this.store.saveTask(task);
      }
      const request =
        intent.mergeVerificationRequested ??
        (retry || (source && intent.retry) ? 'retry' : undefined);
      const observed = await this.readReviewRoutingPR(
        task,
        provider,
        request,
        intent.clarification,
      );
      if (!observed || !current()) return this.store.getTask(task.id);
      if (await this.reviewRoutingConflict(task, observed, request, intent.clarification))
        return this.store.getTask(task.id);
      if (!current()) return this.store.getTask(task.id);
      if (
        request === 'verify' &&
        !intent.mergeVerification &&
        observed.state === 'open' &&
        sameReviewTarget(target, observed)
      ) {
        delete intent.mergeVerificationRequested;
        if (!retry) {
          this.state(task, 'needs_input', 'The PR is open. Retry the original review to continue.');
          return task;
        }
        this.store.saveTask(task);
      } else if (
        intent.mergeVerification ||
        request === 'verify' ||
        ((request || source) && observed.state === 'merged')
      )
        return await this.queueMergeVerification(task, observed, false, intent.clarification);
      await this.retireIncludedFix(task, observed);
      if (!current()) return this.store.getTask(task.id);
      if (intent.retryAt && intent.retryAt > Date.now()) {
        if (retry) this.store.saveTask(task);
        return task;
      }
      if (
        observed.state === 'merged' &&
        this.broker.outbox.writeEvidence(task.id, intent.marker) === 'refused'
      ) {
        this.state(
          task,
          'needs_input',
          'The draft creation was refused. Verify the merged PR against its original target.',
        );
        return task;
      }
      const handle = await this.broker.resolveGitHubDraft(
        task,
        provider,
        ready(observed) &&
          !needsReviewChecks(task, observed) &&
          sameRevision(intent.revision, observed)
          ? async (owner) => {
              const fresh = await this.broker.readReviewPR(task, provider);
              if ((await this.broker.readReviewAccount(task, this.provider(ref))) !== owner)
                throw new AppError(
                  'draft_owner_changed',
                  'The GitHub account changed before draft creation.',
                );
              if (
                !ready(fresh) ||
                needsReviewChecks(task, fresh) ||
                !sameRevision(intent.revision, fresh)
              )
                throw new AppError(
                  'draft_revision_changed',
                  'The PR changed before draft creation.',
                );
              if (!current())
                throw new AppError('stale_task', 'The task changed before draft creation.');
              this.broker.assertOpenReview(task);
              const latest = this.store.getTask(task.id);
              if (latest.draftStart!.owner && latest.draftStart!.owner !== owner)
                throw new AppError(
                  'draft_owner_changed',
                  'The GitHub account changed before draft creation.',
                );
              latest.draftStart!.owner = intent.owner = owner;
              this.store.saveTask(latest);
            }
          : undefined,
      );
      const account = handle && (await this.broker.readReviewAccount(task, this.provider(ref)));
      const pr = await this.broker.readReviewPR(task, provider);
      const followRetry = request === 'retry' && !approval && (!handle || account === intent.owner);
      if (
        (followRetry || (!handle && source)) &&
        pr.state === 'merged' &&
        pr.head === intent.revision.head &&
        sameReviewTarget(target, pr)
      )
        return await this.verifyMergeAfterLookup(
          task,
          pr,
          request,
          intent.clarification,
          groupGeneration,
        );
      const localDraft = !!(
        handle &&
        !provider.reviewAccount &&
        provider.idempotentReviewCreation &&
        task.snapshot?.status === 'draft' &&
        sameRevision(task.snapshot.revision, intent.revision) &&
        !this.draftHasWork(handle, task.snapshot)
      );
      const compatible =
        ready(pr) &&
        (sameRevision(intent.revision, pr) ||
          (intent.revision.head === pr.head &&
            intent.revision.base !== pr.base &&
            (localDraft ||
              !!(await provider.targetAdvanced?.(ref, intent.revision.base, pr.base))) &&
            (await this.broker
              .readReviewPR(task, provider)
              .then((fresh) => ready(fresh) && sameRevision(pr, fresh)))));
      if (!current()) return this.store.getTask(task.id);
      if (approval && !this.matchesReviewLimitRevision(task, pr, approval.revision)) {
        if (handle) {
          task.review = handle;
          if (provider.reviewAccount) task.reviewAdmission = handle.id;
          delete task.draftStart;
        } else if (
          ['not_started', 'refused'].includes(
            this.broker.outbox.writeEvidence(task.id, intent.marker),
          )
        ) {
          delete task.draftStart;
        } else {
          return this.deferDraftStart(
            task,
            new AppError(
              'draft_lookup_pending',
              'Waiting for the original GitHub review to become visible.',
            ),
          );
        }
        return this.holdMovedReviewLimit(task, pr, provider);
      }
      if (handle) {
        task.review = handle;
        if (provider.reviewAccount) task.reviewAdmission = handle.id;
        const snapshot = task.snapshot;
        if (
          !compatible ||
          this.hasObservedMerge(task) ||
          !sameRevision(handle.revision, intent.revision) ||
          (provider.reviewAccount &&
            (!snapshot ||
              account !== intent.owner ||
              !this.initialDraftMatches(task, snapshot, intent.owner)))
        ) {
          delete task.draftStart;
          task.reviewFinished = false;
          task.resumeState = 'reviewing';
          this.state(task, 'needs_input', draftInspectionRequired);
          return task;
        }
        if (needsReviewChecks(task, pr) && !(localDraft && !sameRevision(intent.revision, pr))) {
          if (pr.checks === 'failing' && task.reviewAdmission) {
            if (intent.clarification?.trim())
              this.rememberClarification(task, intent.clarification);
            delete task.draftStart;
          } else {
            task.review = undefined;
            delete task.reviewAdmission;
          }
          await this.holdReviewForChecks(task, pr);
          return task;
        }
        if (!sameRevision(intent.revision, pr) && snapshot) {
          this.broker.assertCurrentDraftObservation(task, handle, snapshot);
          this.store.transaction(() => {
            delete task.draftStart;
            if (intent.clarification?.trim())
              this.rememberClarification(task, intent.clarification);
            this.restartNativeReview(
              task,
              pr,
              snapshot,
              'The target branch advanced. Reviewing the updated change.',
            );
            if (provider.reviewAccount) task.reviewAdmission = handle.id;
            this.store.saveTask(task);
          });
          return task;
        }
        task.pr = pr;
        task.revision = revisionOf(pr);
        return this.enqueueReview(task, intent.retry, intent.clarification);
      }
      if (pr.state === 'open') this.broker.assertOpenReview(task);
      if (openTarget(pr) && needsReviewChecks(task, pr)) {
        // Preserve the owner's retry after a definitive refusal. No draft needs replacing.
        if (
          pr.checks === 'failing' &&
          !this.hasRefusedDraft(task) &&
          this.broker.outbox.writeEvidence(task.id, intent.marker) === 'not_started'
        ) {
          if (intent.clarification?.trim()) this.rememberClarification(task, intent.clarification);
          if (intent.ref && intent.target) task.round = Math.max(0, task.round - 1);
          delete task.draftStart;
          task.revision = revisionOf(pr);
          if (intent.previousPublishedReview) {
            task.review = intent.previousPublishedReview;
            task.reviewAdmission = task.review.id;
            task.snapshot = task.feedback;
            task.mergeVerificationRequest = {
              kind: 'retry',
              clarification: intent.clarification,
              retryAt: 0,
              delay: 7500,
            };
          }
        }
        await this.holdReviewForChecks(task, pr);
        return task;
      }
      if (ready(pr) && sameRevision(intent.revision, pr))
        throw new AppError(
          'draft_revision_changed',
          'The PR changed while checking draft creation.',
        );
      if (!openTarget(pr)) {
        this.state(
          task,
          'needs_input',
          'The PR or its branches changed. Inspect it before starting review.',
        );
        return task;
      }
      delete task.draftStart;
      this.invalidate(task, pr);
      this.state(task, 'queued', 'New revision is ready for review');
      return task;
    } catch (error) {
      if (!current()) return this.store.getTask(task.id);
      if (isDraftStartRetry(error)) return this.deferDraftStart(task, error);
      if (error instanceof AppError && error.code === 'draft_dismissed') {
        this.state(task, 'needs_input', error.message);
        return task;
      }
      this.state(task, 'needs_input', redact(String(error)));
      throw error;
    }
  }

  private deferDraftStart(task: Task, error: unknown) {
    const intent = task.draftStart!;
    const delay = Math.min(300000, (intent.delay ?? 7500) * 2);
    intent.delay = delay;
    intent.retryAt = Math.max(
      Date.now() + delay,
      error instanceof GitHubRetryError ? error.until : 0,
    );
    this.state(
      task,
      'queued',
      intent.mergeVerification || intent.mergeVerificationRequested === 'verify'
        ? 'Waiting for the original GitHub review before verifying the merge'
        : 'Waiting to retry the GitHub review draft',
    );
    this.store.event(task.id, 'review.create_deferred', {
      marker: intent.marker,
      code: error instanceof AppError ? error.code : undefined,
      retryAt: intent.retryAt,
    });
    return task;
  }

  private initialDraftMatches(task: Task, snapshot: ReviewSnapshot, owner?: string) {
    const handle = task.review!;
    return (
      !!owner &&
      snapshot.authorId === owner &&
      handle.authorId === owner &&
      (!task.draftStart || task.draftStart.marker === handle.marker) &&
      snapshot.status === 'draft' &&
      sameRevision(handle.revision, snapshot.revision) &&
      !this.draftHasWork(handle, snapshot)
    );
  }

  async checkInitialGitHubDraft(job: Job, cancelled: () => boolean) {
    try {
      const prepared = await this.lock(job.taskId, async () => {
        const task = this.store.getTask(job.taskId);
        if (
          cancelled() ||
          !task.review ||
          task.reviewAdmission !== task.review.id ||
          task.generation !== job.generation ||
          task.state !== 'reviewing'
        )
          return false;
        const ref = prRef(task);
        const provider = this.provider(ref);
        const owner = await this.broker.readReviewAccount(task, provider);
        if (owner !== task.review.authorId)
          throw new AppError('draft_changed', draftInspectionRequired);
        const snapshot = await this.broker.readReviewObservation(
          task,
          task.review,
          task.snapshot,
          provider,
        );
        assertReviewNotDismissed(snapshot);
        if (snapshot.readUnavailable)
          throw new AppError('draft_lookup_pending', 'Waiting to read the original GitHub review.');
        if (!this.initialDraftMatches(task, snapshot, owner)) {
          task.snapshot = snapshot;
          this.store.saveTask(task);
        }
        return { task, ref, provider, owner, snapshot, handle: task.review };
      });
      if (!prepared || cancelled()) return false;
      const { ref, provider, owner, snapshot, handle } = prepared;
      const observed = await this.broker.readReviewPR(prepared.task, provider, {
        deferMerge: true,
      });
      return await this.lock(job.taskId, async () => {
        const task = this.store.getTask(job.taskId);
        // A merge observed during the read still matters if this claim was cancelled.
        if (observed.state === 'merged' && isDeepStrictEqual(task.ref, ref))
          await this.conflictingObservedMerge(task, observed, true);
        if (
          cancelled() ||
          task.review?.id !== handle.id ||
          task.review.marker !== handle.marker ||
          task.reviewAdmission !== handle.id ||
          task.generation !== job.generation ||
          task.state !== 'reviewing'
        )
          return false;
        const pr = (await this.retireIncludedFix(task, observed)) ?? observed;
        const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
        if (
          cancelled() ||
          this.store.getTask(task.id).generation !== job.generation ||
          (group &&
            (group.generation !== job.groupGeneration ||
              group.deletedAt ||
              group.deletion ||
              group.daddyState === 'paused' ||
              group.daddyState === 'archived'))
        )
          return false;
        const approval = task.reviewLimitResume;
        if (approval && !this.matchesReviewLimitRevision(task, pr, approval.revision)) {
          await this.holdMovedReviewLimit(task, pr, provider);
          return false;
        }
        if (snapshot.status === 'missing' && !snapshot.authorId)
          throw new AppError(
            'draft_lookup_pending',
            'Waiting for the original GitHub review to become visible.',
          );
        const open =
          sameOpenTarget(task.pr, pr) &&
          task.pr?.targetCloneUrl === pr.targetCloneUrl &&
          !this.broker.draftBlocksReview(task, pr) &&
          !this.blocksReviewForConflict(task, pr);
        if (pr.state === 'open' && this.hasObservedMerge(task))
          throw new AppError('draft_changed', draftInspectionRequired);
        if (open && this.initialDraftMatches(task, snapshot, owner)) {
          if (needsReviewChecks(task, pr)) {
            this.parkReviewForCI(task, job, pr);
            return false;
          }
          if (sameRevision(task.revision, pr)) {
            const previous = await this.readPreviousPublication(task, pr);
            const earlier = await this.readEarlierPublications(task, previous?.pr ?? pr);
            const sourcesRefreshed = !!previous || earlier.snapshots.length > 0;
            const latestPR = sourcesRefreshed ? await this.recheckReviewPR(task, earlier.pr) : pr;
            if ((await this.broker.readReviewAccount(task, provider)) !== owner)
              throw new AppError('draft_changed', draftInspectionRequired);
            const latestDraft = await this.broker.readReviewObservation(
              task,
              task.review,
              snapshot,
              provider,
            );
            if (
              cancelled() ||
              !this.currentReviewStart(task) ||
              (task.groupId && this.store.getGroup(task.groupId).generation !== group?.generation)
            )
              return false;
            this.broker.assertOpenReview(task);
            assertReviewNotDismissed(latestDraft);
            if (
              latestDraft.readUnavailable ||
              (latestDraft.status === 'missing' && !latestDraft.authorId)
            )
              throw new AppError(
                'draft_lookup_pending',
                'Waiting for the original GitHub review to become visible.',
              );
            if (!this.initialDraftMatches(task, latestDraft, owner)) {
              task.snapshot = latestDraft;
              task.resumeState = 'reviewing';
              this.state(task, 'needs_input', draftInspectionRequired);
              return false;
            }
            if (this.blocksReviewForConflict(task, latestPR))
              throw new AppError('draft_changed', draftInspectionRequired);
            if (needsReviewChecks(task, latestPR)) {
              this.parkReviewForCI(task, job, latestPR);
              return false;
            }
            task.pr = latestPR;
            this.excludeChangedHistoricalFeedback(task, latestPR);
            if (previous) {
              task.sourcePublishedFeedback = previous.snapshot;
              this.setFeedback(task, previous.snapshot, task.previousPublishedReview);
            }
            task.earlierPublishedFeedback = earlier.snapshots.length
              ? earlier.snapshots
              : undefined;
            this.store.saveTask(task);
            return true;
          }
          if (
            task.revision?.head === pr.head &&
            task.revision.base !== pr.base &&
            (await provider.targetAdvanced?.(ref, task.revision.base, pr.base))
          ) {
            const latest = await this.broker.readReviewPR(task, provider);
            await this.retainObservedMerge(task, pr, latest);
            const currentGroup = task.groupId ? this.store.getGroup(task.groupId) : undefined;
            if (
              cancelled() ||
              this.store.getTask(task.id).generation !== job.generation ||
              currentGroup?.generation !== group?.generation ||
              currentGroup?.deletedAt ||
              currentGroup?.deletion ||
              currentGroup?.daddyState === 'paused' ||
              currentGroup?.daddyState === 'archived'
            )
              return false;
            if (
              !sameRevision(pr, latest) ||
              !sameOpenTarget(pr, latest) ||
              this.broker.draftBlocksReview(task, latest, pr) ||
              this.blocksReviewForConflict(task, latest) ||
              pr.targetCloneUrl !== latest.targetCloneUrl
            )
              throw new AppError(
                'draft_revision_changed',
                'The PR moved again before reviewer admission.',
              );
            if (needsReviewChecks(task, latest)) {
              this.parkReviewForCI(task, job, latest);
              return false;
            }
            this.store.transaction(() => {
              this.restartNativeReview(
                task,
                latest,
                snapshot,
                'The target branch advanced. Reviewing the updated change.',
              );
              task.reviewAdmission = task.review!.id;
              this.store.saveTask(task);
            });
            return false;
          }
        }
        task.snapshot = snapshot;
        task.resumeState = 'reviewing';
        this.state(task, 'needs_input', draftInspectionRequired);
        return false;
      });
    } catch (error) {
      if (isDraftStartRetry(error) && !(error instanceof GitHubRetryError))
        throw new GitHubRetryError(
          'github_read_unavailable',
          redact(String(error)),
          Date.now() + 15000,
          false,
          503,
        );
      throw error;
    }
  }

  private currentReviewStart(task: Task, allowPaused = false) {
    const current = this.store.getTask(task.id);
    const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
    return (
      current.generation === task.generation &&
      (current.state !== 'paused' || (allowPaused && task.state === 'paused')) &&
      current.draftStart?.marker === task.draftStart?.marker &&
      !group?.deletedAt &&
      !group?.deletion &&
      group?.daddyState !== 'paused' &&
      group?.daddyState !== 'archived'
    );
  }
  private knownDraftSummary(taskId: string, handle: ReviewHandle, body: string, runId?: string) {
    const suffix = `\n\n<!-- ${handle.marker} -->`;
    const digest = createHash('sha256')
      .update(JSON.stringify({ body: body.slice(0, -suffix.length) }))
      .digest('hex');
    return (
      (!runId && body === 'Review in progress.' + suffix) ||
      (body.endsWith(suffix) &&
        this.store.db
          .prepare(
            "SELECT 1 FROM operations WHERE task_id=? AND id GLOB ? AND request=? AND status='done'",
          )
          .get(taskId, `${handle.marker}:${runId ?? '*'}:set_summary:*`, digest))
    );
  }
  private recordedDraft(task: Task, draft: ReviewSnapshot, summaryRunId?: string) {
    const handle = task.review!;
    if (
      !handle.authorId ||
      draft.authorId !== handle.authorId ||
      !this.knownDraftSummary(task.id, handle, draft.body, summaryRunId)
    )
      return false;
    const receipt = this.store.db.prepare(
      "SELECT 1 FROM operations WHERE task_id=? AND (id GLOB ? OR id GLOB ?) AND status='done' AND json_extract(result,'$.id')=? AND json_extract(result,'$.body')=?",
    );
    return (
      !!this.draftWriteJournal(task, draft, true) &&
      draft.comments.every((comment) =>
        receipt.get(
          task.id,
          handle.marker + ':comment:*',
          handle.marker + ':*:edit_comment:*',
          comment.id,
          comment.body,
        ),
      )
    );
  }
  private draftWriteJournal(task: Task, draft: ReviewSnapshot, onlyObserved = false) {
    const handle = task.review!;
    const observations = this.store.db
      .prepare(
        `SELECT id, data FROM events WHERE task_id=? AND type='review.write_order'
         AND json_extract(data,'$.marker')=? ORDER BY id`,
      )
      .all(task.id, handle.marker);
    if (onlyObserved && !observations.length) return [];
    if (!handle.authorId || draft.authorId !== handle.authorId) return;
    const prefix = handle.marker + ':';
    const writes = this.store.db
      .prepare(
        `WITH write_events AS MATERIALIZED (
           SELECT json_extract(data,'$.operationId') AS operation_id,
                  MAX(CASE WHEN type='operation.started' THEN id END) AS started,
                  MAX(CASE WHEN type IN ('operation.completed','operation.recovered') THEN id END) AS confirmed
           FROM events
           WHERE task_id=? AND type IN ('operation.started','operation.completed','operation.recovered')
           GROUP BY operation_id
         )
         SELECT o.id, o.request, o.result, e.started, e.confirmed
         FROM operations o LEFT JOIN write_events e ON e.operation_id=o.id
         WHERE o.task_id=? AND o.status='done' AND
           (o.id GLOB ? OR o.id GLOB ? OR o.id GLOB ? OR o.id GLOB ?)
         ORDER BY e.confirmed`,
      )
      .all(
        task.id,
        task.id,
        prefix + 'comment:*',
        prefix + '*:edit_comment:*',
        prefix + '*:remove_comment:*',
        prefix + '*:set_summary:*',
      );
    const byField = new Map<string, { id: number; operationId?: string; settled?: boolean }>();
    for (const row of observations) {
      const { field, operationId, settled } = JSON.parse(String(row.data)) as {
        field: string;
        operationId?: string;
        settled?: boolean;
      };
      byField.set(field, { id: Number(row.id), operationId, settled });
    }
    const summary = this.draftSummaryRequest(handle, draft.body);
    for (const [field, observed] of byField) {
      const fieldWrites = writes.filter((write) => {
        if (!field) return String(write.id).slice(prefix.length).split(':')[1] === 'set_summary';
        return JSON.parse(String(write.result))?.id === field;
      });
      if (!observed.settled) return;
      const observedWrite = fieldWrites.find((write) => write.id === observed.operationId);
      // The settled read confirms the exact done operation even if its completion event is missing.
      // A different write with no reliable order may have superseded that read.
      if (
        fieldWrites.some(
          (write) =>
            write !== observedWrite &&
            write.confirmed == null &&
            (write.started == null || Number(write.started) > observed.id),
        )
      )
        return;
      const next = fieldWrites.filter((write) => Number(write.confirmed) > observed.id).at(-1);
      // A successful deletion is terminal for this native ID, even if an earlier
      // edit's response arrives later. Absence alone is never a deletion receipt.
      const removal = field
        ? fieldWrites.find(
            (write) =>
              String(write.id).slice(prefix.length).split(':')[1] === 'remove_comment' &&
              (write.confirmed != null || write === observedWrite) &&
              JSON.parse(String(write.result))?.confirmed === true,
          )
        : undefined;
      const latest = removal ?? next ?? observedWrite;
      if (!latest) return;
      if (
        removal
          ? draft.comments.some((comment) => comment.id === field)
          : field
            ? draft.comments.find((comment) => comment.id === field)?.body !==
              JSON.parse(String(latest.result)).body
            : summary !== latest.request
      )
        return;
      if (observedWrite && (!next || observedWrite.confirmed == null))
        observedWrite.confirmed = observed.id;
    }
    return writes.sort((a, b) => Number(a.confirmed) - Number(b.confirmed));
  }

  private draftSummaryRequest(handle: ReviewHandle, body: string) {
    const suffix = `\n\n<!-- ${handle.marker} -->`;
    if (body.endsWith(suffix))
      return createHash('sha256')
        .update(JSON.stringify({ body: body.slice(0, -suffix.length) }))
        .digest('hex');
  }

  private matchesLatestDraftWrites(task: Task, draft: ReviewSnapshot) {
    const writes = this.draftWriteJournal(task, draft);
    if (!writes) return false;
    const handle = task.review!;
    const prefix = handle.marker + ':';
    const comments = new Map<string, { body: string; location?: ReviewComment['location'] }>();
    const removed = new Set<string>();
    let summaryRequest: string | undefined;
    let legacyRemovals: Map<string, string> | undefined;
    for (const write of writes) {
      if (write.confirmed == null) return false;
      const [scope, tool] = String(write.id).slice(prefix.length).split(':');
      if (scope !== 'comment' && tool === 'set_summary') {
        summaryRequest = String(write.request);
        continue;
      }
      const result = JSON.parse(String(write.result)) as
        (Partial<ReviewComment> & { confirmed?: boolean }) | null;
      if (scope !== 'comment' && tool === 'remove_comment') {
        // Older removal receipts only stored null. Match the confirmed request to its decision.
        if (result === null) legacyRemovals ??= legacyRemovalIds(this.store, task.id);
        const id =
          result === null
            ? legacyRemovals?.get(String(write.request))
            : result.confirmed === true
              ? result.id
              : undefined;
        if (!id || removed.has(id)) return false;
        removed.add(id);
      } else {
        if (!result?.id || typeof result.body !== 'string') return false;
        if (comments.has(result.id) !== (scope !== 'comment')) return false;
        comments.set(result.id, {
          body: result.body,
          location: scope === 'comment' ? result.location : comments.get(result.id)?.location,
        });
      }
    }
    for (const id of removed) if (!comments.delete(id)) return false;
    for (const { id, body, location } of draft.comments) {
      const expected = comments.get(id);
      if (expected?.body !== body) return false;
      // GitLab's draft create/read API exposes the same position, including renames.
      if (
        task.ref.provider === 'gitlab' &&
        (expected.location?.path !== location?.path ||
          expected.location?.oldPath !== location?.oldPath ||
          expected.location?.line !== location?.line ||
          expected.location?.side !== location?.side)
      )
        return false;
      comments.delete(id);
    }
    if (comments.size) return false;
    const suffix = `

<!-- ${handle.marker} -->`;
    if (!summaryRequest) return draft.body === 'Review in progress.' + suffix;
    return this.draftSummaryRequest(handle, draft.body) === summaryRequest;
  }

  private draftRechecked(task: Task, runId: string, snapshot: ReviewSnapshot) {
    if (!task.draftRecheck) return true;
    const key = task.review!.marker + ':' + runId;
    const done = this.store.db.prepare(
      "SELECT 1 FROM operations WHERE task_id=? AND id GLOB ? AND status='done' AND json_extract(result,'$.id')=? AND json_extract(result,'$.body')=?",
    );
    const summary = this.store.db
      .prepare("SELECT 1 FROM operations WHERE task_id=? AND id GLOB ? AND status='done'")
      .get(task.id, key + ':set_summary:*');
    const missed = snapshot.comments.some(
      (c) =>
        task.draftRecheck!.commentIds.includes(c.id) &&
        !done.get(task.id, key + ':edit_comment:*', c.id, c.body),
    );
    return !!summary && !missed;
  }

  // A comment review can release findings without attesting that the whole change passed.
  private async verifyPartialDraft(
    task: Task,
    pr: PullRequest,
    snapshot: ReviewSnapshot,
    runId: string,
    { publishing = false, liveRecheck = false } = {},
  ) {
    const handle = task.review!;
    if (
      !sameOpenTarget(task.pr, pr) ||
      pr.head !== handle.revision.head ||
      !sameRevision(task.revision, handle.revision) ||
      snapshot.revision.head !== pr.head ||
      (snapshot.status !== 'draft' && snapshot.status !== 'published') ||
      (pr.base !== handle.revision.base &&
        !(await this.provider(prRef(task)).targetAdvanced?.(
          prRef(task),
          handle.revision.base,
          pr.base,
        )))
    )
      throw new AppError(
        'stale_revision',
        'The PR changed before its recorded findings could be published.',
      );
    this.broker.reconcileDraftEdits(task, snapshot);
    const failed = this.store.job(runId);
    const accepted = task.quotaReviewPublication;
    // A live recheck confirms the visible findings anew. Receipt order can differ
    // from provider write order, and older removed findings may lack journal entries.
    const confirmed = accepted
      ? accepted.reviewId === handle.id && accepted.fingerprint === draftFingerprint(snapshot)
      : liveRecheck
        ? this.recordedDraft(task, snapshot, runId)
        : this.matchesLatestDraftWrites(task, snapshot);
    if (
      !confirmed ||
      (failed &&
        (failed.quotaReview || codexQuotaFailure(failed)) &&
        !sameRevision(pr, handle.revision))
    )
      throw new AppError('draft_changed', draftInspectionRequired);
    for (const row of this.store.pendingReviewWrites(task.id, handle.marker)) {
      const key = String(row.id);
      if (key === handle.marker + ':publish' && (publishing || !this.broker.outbox.isActive(key)))
        continue;
      // A missing add has no visible comment to release. Never replay it or mark it successful.
      if (
        key.startsWith(handle.marker + ':comment:') &&
        !this.broker.outbox.isActive(key) &&
        !snapshot.comments.some((c) => c.body.includes('<!-- ' + key + ' -->'))
      )
        continue;
      throw new AppError('draft_unconfirmed', draftSyncPending);
    }
    if (!this.draftRechecked(task, runId, snapshot))
      throw new AppError('draft_unconfirmed', draftSyncPending);
  }

  private async stageReviewFindings(task: Task, job: Job, result: AgentResult, pr: PullRequest) {
    if (job.kind !== 'review' || !task.review) return false;
    const evidence: PrEvidence = { report: { kind: 'review', result } };
    if (
      this.hasObservedMerge(task) ||
      this.prAction(task, pr, evidence).kind !== 'publish-findings'
    )
      return false;
    const snapshot = await this.broker.readAttachedReview(task, task.review, task.snapshot);
    if (
      snapshot.status !== 'draft' ||
      (this.broker.hasReviewObservation(task, task.review) &&
        !this.broker.matchesCheckedDraft(task, job, snapshot))
    )
      return false;
    const action = this.prAction(task, pr, { ...evidence, nativeReview: snapshot });
    if (action.kind === 'repair' && !job.quotaReview && !codexQuotaFailure(job))
      return this.applyRepair(task, pr, action, { snapshot, finishingRun: true });
    if (
      action.kind !== 'publish-findings' ||
      (job.nativeReviewMarker && job.nativeReviewMarker !== task.review.marker)
    )
      return false;
    try {
      const liveRecheck =
        task.ref.provider === 'github' &&
        !!(task.draftRecheck || task.feedbackRecheck) &&
        job.status === 'running' &&
        !job.deferredResult &&
        !job.quotaReview &&
        !job.quotaStoppedAt;
      await this.verifyPartialDraft(task, pr, snapshot, job.id, { liveRecheck });
    } catch (error) {
      if (
        error instanceof AppError &&
        ['draft_changed', 'draft_unconfirmed', 'stale_revision'].includes(error.code)
      )
        return false;
      throw error;
    }
    this.broker.assertOpenReview(task);
    if (
      this.broker.hasReviewObservation(task, task.review) &&
      !this.broker.matchesCheckedDraft(task, job, snapshot)
    )
      return false;
    task.reviewFinished = false;
    task.partialReview = {
      reviewId: task.review.id,
      runId: job.id,
      question: result.question?.trim() || undefined,
      limitation: result.summary,
    };
    task.snapshot = snapshot;
    task.quotaReviewPublication = this.reviewPublicationEvidence(task, snapshot);
    task.resumeState = 'reviewing';
    this.state(
      task,
      'awaiting_publication',
      'Publishing recorded findings from an incomplete review',
    );
    return true;
  }

  private async releaseReviewFindings(task: Task) {
    const partial = task.partialReview!;
    if (task.review?.id !== partial.reviewId)
      throw new AppError('stale_review', 'The draft review changed before publication.');
    const verify = async (pr: PullRequest, native: ReviewSnapshot) =>
      this.verifyPartialDraft(task, pr, native, partial.runId, { publishing: true });
    const snapshot = await this.broker.publish(task, verify);
    const pr = await this.broker.readReviewPR(task);
    this.broker.assertOpenReview(task);
    if (snapshot.status !== 'published')
      throw new AppError(
        'publication_unconfirmed',
        'Waiting for GitHub to confirm publication of the review findings.',
      );
    await verify(pr, snapshot);
    task.snapshot = snapshot;
    this.setFeedback(task, snapshot);
    if (partial.question)
      task.openReviewQuestion = {
        head: snapshot.revision.head,
        revision: snapshot.revision,
        runId: partial.runId,
        text: redact(partial.question),
      };
    task.draftRecheck = undefined;
    this.store.saveTask(task);
    await this.afterPublishedReview(task, pr, snapshot);
    return task;
  }

  private reviewQuestionBeforePause(task: Task) {
    if (
      !task.revision ||
      (task.state !== 'paused' && task.state !== 'needs_input') ||
      (task.state === 'paused' && task.resumeState !== 'needs_input') ||
      (task.review && !sameRevision(task.review.revision, task.revision))
    )
      return;
    const rows = this.store.db
      .prepare(
        "SELECT id,run_id,data FROM events WHERE task_id=? AND type='task.state' ORDER BY id DESC",
      )
      .iterate(task.id);
    const next = () => {
      const row = rows.next().value;
      return (
        row && {
          ...JSON.parse(String(row.data)),
          eventId: Number(row.id),
          runId: row.run_id,
        }
      );
    };
    let generation = task.generation;
    let cutoff = Number.MAX_SAFE_INTEGER;
    let before;
    try {
      let row = next();
      let expectedState = task.state;
      let resumedReason: string | undefined;
      // A resume can carry forward the wait either after a pause or directly
      // from needs_input. Neither transition answers the originating request.
      while (row?.state === expectedState && row.generation === generation) {
        if ((row.head && row.head !== task.revision.head) || row.reviewDispute) return;
        if (row.state === 'paused') {
          if (row.runId || (row.previousState && row.previousState !== 'needs_input')) return;
          generation--;
          resumedReason = undefined;
        } else {
          if (
            typeof row.reason !== 'string' ||
            (resumedReason &&
              resumedReason !== resumedProviderState &&
              resumedReason !== row.reason)
          )
            return;
          if (row.runId) {
            before = row;
            break;
          }
          if (row.previousState === 'needs_input' && row.reason === resumedProviderState) {
            cutoff = row.eventId - 1;
            row = next();
            continue;
          }
          if (row.previousState && row.previousState !== 'paused') return;
          resumedReason = row.reason;
          expectedState = 'paused';
          cutoff = row.eventId - 1;
          row = next();
          continue;
        }
        expectedState = 'needs_input';
        cutoff = row.eventId - 1;
        row = next();
      }
    } finally {
      rows.return?.();
    }
    if (!before) return;
    if (
      before.head !== task.revision.head ||
      (task.inputRequest && task.inputRequest.runId !== before.runId)
    )
      return;
    const job = this.store.jobs(task.id).find((entry) => entry.id === before.runId);
    if (
      job?.kind !== 'review' ||
      job.status !== 'completed' ||
      job.generation !== before.generation
    )
      return;
    const prior: Task = {
      ...task,
      state: 'needs_input',
      reason: before.reason,
      generation: job.generation,
      inputRequest: { runId: job.id, role: job.role, generation: job.generation },
    };
    const accepted =
      this.recordedInputReply(prior, job, cutoff) ??
      // The target branch could deliver an accepted result after a read retry
      // without a separate delivery receipt. The named state owns that reply.
      (!this.store.recordedDelivery(job, cutoff)
        ? this.store.recordedAgentReply(task.id, job.id, cutoff)
        : undefined);
    if (
      accepted &&
      requestsHumanInput(accepted.result) &&
      accepted.result.checkedHead === task.revision.head &&
      accepted.result.question?.trim() &&
      matchesRecordedReplyText(
        before.reason.trim(),
        accepted.result.question.trim(),
        accepted.structured,
      )
    )
      return { question: redact(before.reason), head: task.revision.head, runId: job.id };
  }

  preserveReviewQuestion(task: Task) {
    if (
      !['needs_input', 'paused'].includes(task.state) ||
      !task.revision ||
      task.inputRequest?.reviewDispute
    )
      return;
    const blocker =
      task.state === 'paused'
        ? this.reviewQuestionBeforePause(task)
        : this.coordinationBlocker(task);
    if (!blocker?.question || !blocker.runId || blocker.head !== task.revision.head) return;
    if (task.openReviewQuestion?.runId === blocker.runId) return;
    const job = this.store.jobs(task.id).find((entry) => entry.id === blocker.runId);
    if (
      job?.taskId !== task.id ||
      (job.kind !== 'review' && (job.kind !== 'chat' || !task.openReviewQuestion))
    )
      return;
    task.openReviewQuestion = {
      text: blocker.question,
      runId: blocker.runId,
      head: task.revision.head,
      revision: task.revision,
    };
  }

  ciFixQuestionRunId(task: Task) {
    if (
      task.state === 'needs_input' &&
      task.resumeState === 'fixing' &&
      !task.fixingMergeConflict &&
      sameRevision(task.ciRepairRevision, task.revision) &&
      task.reason !== disputedFindings &&
      task.inputRequest?.role === 'author' &&
      task.inputRequest.generation === task.generation
    )
      return task.inputRequest.runId;
  }

  coordinationBlocker(task: Task) {
    const coverage = coverageBlocker(this.store, task);
    if (coverage) return { ...coverage };
    if (
      task.state === 'needs_input' &&
      task.reviewRecovery?.coordination &&
      !task.reviewRecovery.plan
    )
      return {
        question: task.reviewRecovery.coordination,
        head: task.reviewRecovery.revision.head,
      };
    if (task.draftStart && task.state === 'queued') return;
    const request = task.inputRequest;
    const jobs = task.state === 'needs_input' ? this.store.jobs(task.id) : [];
    const job = request ? jobs.find((entry) => entry.id === request.runId) : jobs.at(-1);
    const open = task.openReviewQuestion;
    const applicable =
      open &&
      open.head === task.revision?.head &&
      (!open.revision || sameRevision(open.revision, task.revision));
    if (
      applicable &&
      open.runId &&
      task.state === 'needs_input' &&
      (!request || (request.runId === open.runId && !request.reviewDispute))
    )
      return { question: redact(open.text), head: open.head, runId: open.runId };
    // Pause and resume carry a named input request to the current generation.
    // The reply job still belongs to the generation that asked the question.
    if (
      task.state === 'needs_input' &&
      request?.generation === task.generation &&
      job?.id === request.runId &&
      job.role === request.role
    )
      return { question: redact(task.reason), head: task.revision?.head, runId: job.id };
    if (
      task.partialReview?.question &&
      (task.state === 'needs_input' || task.snapshot?.status === 'published')
    )
      return {
        question: redact(task.partialReview.question),
        head: task.review?.revision.head,
        runId: task.partialReview.runId,
      };
    if (applicable && task.state !== 'needs_input' && task.state !== 'complete')
      return { question: redact(open.text), head: open.head, runId: open.runId };
    if (task.state !== 'needs_input') return;
    // Older versions replaced an open review request with the failure of a separate chat.
    if (applicable && !open.runId && !request && task.resumeState === 'needs_input') {
      const failedChat = jobs.findLast(
        (entry) =>
          entry.kind === 'chat' &&
          entry.status === 'failed' &&
          entry.generation === task.generation &&
          entry.error === task.reason,
      );
      const originalReview =
        failedChat &&
        jobs
          .slice(0, jobs.indexOf(failedChat))
          .findLast(
            (entry) =>
              entry.kind === 'review' &&
              entry.generation === task.generation &&
              entry.nativeReviewMarker === task.review?.marker &&
              entry.status === 'completed',
          );
      if (originalReview)
        return { question: redact(open.text), head: open.head, runId: originalReview.id };
    }
    const beforePause = this.reviewQuestionBeforePause(task);
    if (beforePause) return beforePause;
    if (!job) {
      if (task.resumeState !== 'reviewing' && (!task.review || task.reviewFinished))
        return { reason: redact(task.reason) };
      return { step: 'review', head: task.revision?.head };
    }
    if (this.ciFixQuestionRunId(task))
      return {
        question: redact(task.reason),
        head: task.revision?.head,
        runId: task.inputRequest?.runId,
      };
    const reply = this.recordedInputReply(task, job);
    const result = reply?.result;
    if (
      reply &&
      result?.question?.trim() &&
      matchesRecordedReplyText(task.reason.trim(), result.question.trim(), reply.structured)
    )
      return { question: redact(task.reason), head: result.checkedHead, runId: job.id };
    if (task.resumeState !== 'reviewing' && (!task.review || task.reviewFinished))
      return { reason: redact(task.reason) };
    return {
      step: job.kind,
      status: result?.status ?? job.status,
      errorCode: job.errorCode,
      head: task.revision?.head,
      mergeConflict: task.pr?.mergeConflict,
    };
  }

  private async retireSupersededDraft(
    task: Task,
    provider: ReviewProvider,
    purpose: 'discard' | 'ci-repair' | 'saved-head' = 'discard',
  ): Promise<boolean | ReviewSnapshot> {
    const inspectionReason = purpose === 'saved-head' ? task.reason : draftInspectionRequired;
    const handle = task.review!,
      ref = prRef(task);
    const snapshot = await this.broker.readAttachedReview(task, handle, task.snapshot, provider);
    if (purpose !== 'discard' && snapshot.status === 'published') return snapshot;
    if (
      snapshot.status === 'published' ||
      snapshot.readUnavailable ||
      this.broker.hasReviewObservation(task, handle) ||
      this.broker.recordedFindings(task, handle).publicationConfirmed ||
      this.broker.hasRecordedDraftFindings(task, handle)
    ) {
      this.state(task, 'needs_input', inspectionReason);
      return false;
    }
    const archiveKey = 'review.archive:' + task.id + ':' + handle.id;
    const archived = this.store.setting<typeof snapshot>(archiveKey);
    const key = handle.marker + ':retire:' + handle.id;
    const pending = this.store.db.prepare('SELECT status FROM operations WHERE id=?').get(key);
    if (snapshot.status === 'missing' && !pending) return true;
    const source = snapshot.status === 'missing' ? archived : snapshot;
    const body = source?.body ?? '';
    if (
      !source ||
      source.status !== 'draft' ||
      source.revision.head !== handle.revision.head ||
      !handle.authorId ||
      source.comments.length ||
      !this.knownDraftSummary(task.id, handle, body) ||
      !provider.prepareDiscardSupersededDraft ||
      (archived && archived.body !== body)
    ) {
      this.state(task, 'needs_input', inspectionReason);
      return false;
    }
    if (!archived)
      this.store.transaction(() => {
        this.store.setSetting(archiveKey, source);
        this.store.event(task.id, 'review.draft_archived', {
          reviewId: handle.id,
          head: source.revision.head,
          archiveKey,
        });
      });
    try {
      await this.broker.outbox.perform(
        task.id,
        key,
        { review: handle.id, head: source.revision.head, body },
        {
          prepare: async () => {
            const discard = await provider.prepareDiscardSupersededDraft!(
              ref,
              handle,
              source,
              this.broker.reviewReadOptions(task, handle),
            );
            return async () => {
              if (this.broker.draftContradictsEvidence(task, handle, []))
                throw new AppError('draft_read_unavailable', draftInspectionRequired);
              await discard();
              return { deleted: true };
            };
          },
        },
        async () => ({
          found: (await this.broker.observeReview(task, handle, provider)).status === 'missing',
          value: { deleted: false },
        }),
        (error) => error instanceof AppError && error.code === 'draft_read_unavailable',
      );
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'draft_read_unavailable') throw error;
      this.state(task, 'needs_input', inspectionReason);
      return false;
    }
    return true;
  }
  private invalidate(task: Task, pr: Task['pr'], cancelRunning = true) {
    restoreFeedbackRecheck(this.store, task);
    if (!pr || !needsFeedbackRecheck(task, pr)) {
      delete task.feedbackRecheck;
      delete task.feedbackRecheckReview;
    }
    if (!pr || !sameOpenTarget(task.pr, pr) || task.revision?.head !== pr.head)
      delete task.obsoleteConflict;
    task.generation++;
    this.store.cancelJobs(task.id);
    if (cancelRunning) this.onCancel(task.id);
    if (
      !task.reviewRecovery?.plan ||
      pr?.branch !== task.reviewRecovery.branch ||
      pr.targetBranch !== task.reviewRecovery.targetBranch
    )
      delete task.reviewRecovery;
    task.review = undefined;
    delete task.reviewedDraft;
    delete task.reviewAdmission;
    delete task.mergedReviewId;
    delete task.mergeVerificationActive;
    delete task.mergeVerificationRequest;
    delete task.conflictFeedbackReview;
    if (!pr || !sameReviewTarget(task.pr, pr) || task.revision?.head !== pr.head) {
      delete task.earlierPublishedReviews;
      delete task.earlierPublishedFeedback;
      delete task.sourcePublishedFeedback;
      if (!pr || !sameReviewTarget(task.pr, pr)) delete task.previousPublishedReview;
    }
    delete task.reviewLessonProof;
    delete task.publicationRetry;
    task.partialReview = undefined;
    delete task.quotaReviewPublication;
    delete task.quotaResumeRunId;
    delete task.quotaResumeWithCurrentInstructions;
    delete task.quotaPause;
    task.draftRecheck = undefined;
    task.snapshot = undefined;
    task.approvedAt = undefined;
    task.checksWaivedAt = undefined;
    delete task.reviewChecksJob;
    delete task.reviewAfterChecks;
    delete task.ciRepairRevision;
    task.reviewFinished = false;
    delete task.completedReview;
    task.pr = pr;
    task.revision = pr ? revisionOf(pr) : undefined;
    task.verifiedMerge = undefined;
    task.fixingMergeConflict = undefined;
    task.conflictCheckpoint = undefined;
    delete task.conflictFeedback;
    this.store.event(task.id, 'revision.changed', {
      revision: task.revision,
      generation: task.generation,
      target: reviewTarget(task),
    });
  }
  private queueReportReview(task: Task) {
    task.reviewFinished = false;
    task.resumeState = 'reviewing';
    this.state(task, 'reviewing', 'The worker report is ready for review');
    this.store.enqueue(
      task,
      'reviewer',
      'review',
      'Verify the worker report and its evidence against the original requirements. Report any missing work.',
    );
  }
  private queueNativeReview(
    task: Task,
    pr: PullRequest,
    reason: string,
    turn: NonNullable<Task['reviewAfterChecks']>,
  ) {
    if (sameRevision(task.revision, pr)) task.pr = pr;
    delete task.reviewChecksJob;
    delete task.quotaReviewPublication;
    if (needsReviewChecks(task, pr)) {
      task.reviewAfterChecks = turn;
      this.state(task, 'awaiting_review_checks', 'Waiting for CI results before review');
      return;
    }
    delete task.reviewAfterChecks;
    this.state(task, 'reviewing', reason);
    const job = this.store.enqueue(task, 'reviewer', 'review', turn.input);
    if (turn.quotaStoppedAt || turn.freshContextRetry || turn.timeoutRetry)
      this.store.saveJob({
        ...job,
        freshContextRetry: turn.freshContextRetry,
        timeoutRetry: turn.timeoutRetry,
        instructions:
          turn.quotaStoppedAt && !turn.useCurrentInstructions
            ? turn.instructions
            : job.instructions,
        admittedPR: turn.admittedPR,
        quotaReview: turn.quotaReview,
        quotaStoppedAt: turn.quotaStoppedAt,
        firstAttemptId: turn.firstAttemptId,
      });
  }
  private hasFullReviewForCorrection(task: Task) {
    const feedback = task.feedback;
    if (feedback?.status !== 'published' || !feedback.comments.length) return false;
    // A partial publication also delivers feedback, but establishes no prior coverage.
    const last = this.store.db
      .prepare(
        `SELECT type, data FROM events WHERE task_id=?
         AND type IN ('review.published','review.findings_published') ORDER BY id DESC LIMIT 1`,
      )
      .get(task.id);
    if (last?.type !== 'review.published') return false;
    const { snapshot } = JSON.parse(String(last.data)) as { snapshot?: ReviewSnapshot };
    return (
      snapshot?.status === 'published' &&
      snapshot.url === feedback.url &&
      snapshot.url.split('#')[0] === task.ref.url.split('#')[0] &&
      sameRevision(snapshot.revision, feedback.revision) &&
      feedbackFingerprint(snapshot) === feedbackFingerprint(feedback)
    );
  }
  private restartNativeReview(
    task: Task,
    pr: PullRequest,
    draft: ReviewSnapshot,
    reason: string,
    retry: Pick<Job, 'freshContextRetry' | 'timeoutRetry'> = task.reviewAfterChecks ?? {},
  ) {
    const handle = task.review!;
    if (this.broker.draftContradictsEvidence(task, handle, draft.comments)) {
      const previous = task.snapshot;
      this.invalidate(task, pr);
      task.review = handle;
      task.snapshot = previous;
      task.resumeState = 'reviewing';
      this.state(task, 'needs_input', draftInspectionRequired);
      return;
    }
    const hasWork = this.draftHasWork(handle, draft);
    const recheck =
      !sameRevision(handle.revision, pr) && hasWork
        ? { commentIds: draft.comments.map((comment) => comment.id) }
        : task.draftRecheck;
    const emptyDraftMoved =
      !hasWork &&
      !recheck &&
      !task.partialReview &&
      handle.revision.head === pr.head &&
      handle.revision.base !== pr.base &&
      sameOpenTarget(task.pr, pr);
    const correction =
      emptyDraftMoved &&
      task.kind === 'code' &&
      task.feedback?.revision.head !== pr.head &&
      this.hasFullReviewForCorrection(task);
    const waiting = emptyDraftMoved
      ? this.store
          .activeJobs(task.id)
          .find(
            (job) =>
              job.kind === 'review' &&
              job.generation === task.generation &&
              job.nativeReviewMarker === handle.marker &&
              !job.deferredResult &&
              !job.threadId &&
              !job.turnId &&
              !this.store.db
                .prepare(
                  "SELECT 1 FROM events WHERE task_id=? AND run_id=? AND type IN ('runtime.execution','session.attached') LIMIT 1",
                )
                .get(task.id, job.id),
          )
      : undefined;
    // The old run cannot release feedback or authorize a merge after the generation changes.
    if (!sameRevision(handle.revision, pr))
      this.broker.assertCurrentDraftObservation(task, handle, draft);
    this.invalidate(task, pr);
    task.reviewerThreadId = undefined;
    task.review = { ...handle, revision: revisionOf(pr) };
    task.snapshot = { ...draft, revision: revisionOf(pr) };
    task.draftRecheck = recheck;
    task.resumeState = 'reviewing';
    this.queueNativeReview(task, pr, reason, {
      ...retry,
      input: correction
        ? nativeReviewInstruction(task) +
          ' Read the native draft and decisions. Compare the updated base with the previously reviewed base. Independently recheck affected integrations and all open findings. If ancestry, target or prior coverage is uncertain, review the entire change.'
        : 'Independently review the full current revision. Read the existing native draft and recorded decisions before editing. Verify all earlier published findings.',
    });
    // Keep only the original queue position. The new job owns its input, revision and checks.
    if (waiting && task.state === 'reviewing') {
      const replacement = this.store
        .activeJobs(task.id)
        .find(
          (job) => job.generation === task.generation && job.nativeReviewMarker === handle.marker,
        );
      if (replacement && !replacement.firstAttemptId)
        this.store.saveJob({
          ...replacement,
          firstAttemptId: waiting.firstAttemptId ?? waiting.id,
        });
    }
  }
  private draftHasWork(handle: ReviewHandle, draft: ReviewSnapshot) {
    return (
      draft.comments.length > 0 || draft.body !== `Review in progress.\n\n<!-- ${handle.marker} -->`
    );
  }
  private async draftCarryProblem(task: Task, pr: PullRequest, draft: ReviewSnapshot) {
    const handle = task.review!;
    if (handle.authorId && draft.authorId !== handle.authorId) return draftInspectionRequired;
    this.broker.assertCurrentDraftObservation(task, handle, draft);
    this.broker.reconcileDraftEdits(task, draft);
    if (this.broker.hasUnsettledDraftWrites(task, draft)) return draftSyncPending;
    if (!this.draftHasWork(handle, draft)) return;
    if (!this.recordedDraft(task, draft)) return draftInspectionRequired;
    if (
      !sameRevision(handle.revision, pr) &&
      !(await this.provider(prRef(task)).targetAdvanced?.(
        prRef(task),
        handle.revision.base,
        pr.base,
      ))
    )
      return draftSyncPending;
  }
  matchesResourcePause(task: Task) {
    const pause = task.resourcePause;
    if (!pause) return false;
    if (pause.generation === task.generation) return true;
    if (
      task.ref.provider !== 'github' ||
      task.state !== 'needs_input' ||
      task.resumeState !== 'reviewing' ||
      task.inputRequest ||
      task.reviewFinished ||
      task.pendingFix ||
      task.partialReview ||
      task.snapshot?.status === 'published' ||
      pause.generation > task.generation
    )
      return false;
    // Legacy reconciliation could advance the pinned base before the monitor resumed the task.
    const history = this.resourceReviewHistory(task);
    return !!history && !history.resumed && history.pausedGeneration === pause.generation;
  }

  private reviewWaitingForResources(task: Task) {
    return (
      task.ref.provider === 'github' &&
      task.state === 'needs_input' &&
      task.resumeState === 'reviewing' &&
      (!!task.review || this.resumingMergeVerification(task)) &&
      this.matchesResourcePause(task)
    );
  }

  private resourceReviewHistory(task: Task) {
    const original = task.review?.revision;
    const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
    const job = this.store.jobs(task.id).findLast((run) => run.kind !== 'chat');
    if (
      !original ||
      job?.kind !== 'review' ||
      job.status !== 'cancelled' ||
      job.groupId !== task.groupId ||
      job.groupGeneration !== group?.generation ||
      group?.deletedAt ||
      group?.deletion ||
      group?.daddyState === 'paused' ||
      group?.daddyState === 'archived'
    )
      return;
    const history = this.store.db
      .prepare(
        `SELECT type, data FROM events
         WHERE task_id=? AND type IN ('resource.pause','task.state','revision.changed')
           AND id>(SELECT id FROM events WHERE task_id=? AND run_id=? AND type='job.queued')
         ORDER BY id`,
      )
      .all(task.id, task.id, job.id);
    const pauseIndex = history.findIndex((event) => event.type === 'resource.pause');
    const stopped = history[pauseIndex - 1];
    if (stopped?.type !== 'task.state') return;
    const pause = JSON.parse(String(history[pauseIndex].data)) as { reason: string };
    const before = JSON.parse(String(stopped.data));
    if (
      before.state !== 'needs_input' ||
      before.generation !== job.generation + 1 ||
      before.head !== original.head ||
      before.reason !== pause.reason
    )
      return;

    let generation = before.generation;
    let revision = original;
    let resumed = false;
    let awaitingStaleState = false;
    const bases = [original.base];
    for (const event of history.slice(pauseIndex + 1)) {
      const data = JSON.parse(String(event.data));
      if (event.type === 'revision.changed') {
        if (
          awaitingStaleState ||
          data.generation !== generation + 1 ||
          data.revision?.head !== original.head ||
          !data.revision.base ||
          data.revision.base === revision.base
        )
          return;
        generation = data.generation;
        revision = data.revision;
        bases.push(revision.base);
        awaitingStaleState = true;
      } else if (
        event.type !== 'task.state' ||
        data.state !== 'needs_input' ||
        data.generation !== generation ||
        data.head !== original.head
      ) {
        return;
      } else if (awaitingStaleState) {
        if (data.reason !== staleNativeDraft) return;
        awaitingStaleState = false;
      } else if (data.reason === resumedProviderState) {
        resumed = true;
      } else if (data.reason !== mismatchedDraftRevision || bases.length === 1) {
        return;
      }
    }
    if (
      !awaitingStaleState &&
      generation === task.generation &&
      sameRevision(revision, task.revision)
    )
      return { bases, resumed, pausedGeneration: job.generation + 1 };
  }

  private async resumeReviewAfterResourcePause(
    task: Task,
    observed?: PullRequest,
    clarification?: string,
  ) {
    const handle = task.review;
    if (
      task.ref.provider !== 'github' ||
      task.state !== 'needs_input' ||
      task.resumeState !== 'reviewing' ||
      task.inputRequest ||
      task.reviewFinished ||
      task.pendingFix ||
      task.partialReview ||
      !handle?.authorId ||
      task.snapshot?.status === 'published' ||
      !task.revision ||
      task.revision.head !== handle.revision.head ||
      this.reviewWaitingForResources(task) ||
      this.store.busy(task.id)
    )
      return false;

    const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
    const history = this.resourceReviewHistory(task);
    if (!history?.resumed) return false;
    const { bases } = history;

    const ref = prRef(task),
      provider = this.provider(ref);
    const pr = observed ?? (await this.broker.readReviewPR(task, provider));
    if (
      !sameOpenTarget(task.pr, pr) ||
      pr.draft !== false ||
      pr.head !== handle.revision.head ||
      pr.base === handle.revision.base
    )
      return false;
    const action = this.prAction(task, pr);
    if (action.kind !== 'refresh' && action.kind !== 'continue') return false;
    // Check each persisted base change as well as any advance since the last reconciliation.
    if (bases.at(-1) !== pr.base) bases.push(pr.base);
    for (let i = 1; i < bases.length; i++)
      if (!(await provider.targetAdvanced?.(ref, bases[i - 1], bases[i]))) return false;
    const draft = await this.broker.readObservedReview(task, handle, task.snapshot, provider);
    if (draft.status !== 'draft' || draft.revision.head !== pr.head) return false;
    this.broker.assertCurrentDraftObservation(task, handle, draft);
    this.broker.reconcileDraftEdits(task, draft);
    if (
      this.store.pendingReviewWrites(task.id, handle.marker).length ||
      !this.matchesLatestDraftWrites(task, draft)
    )
      return false;

    const currentPR = await this.broker.readReviewPR(task, provider);
    const current = this.store.getTask(task.id);
    const currentGroup = task.groupId ? this.store.getGroup(task.groupId) : undefined;
    if (
      !sameRevision(currentPR, pr) ||
      !sameOpenTarget(task.pr, currentPR) ||
      currentPR.draft !== false ||
      current.generation !== task.generation ||
      current.state !== task.state ||
      current.reason !== task.reason ||
      currentGroup?.generation !== group?.generation ||
      currentGroup?.deletedAt ||
      currentGroup?.deletion ||
      currentGroup?.daddyState === 'paused' ||
      currentGroup?.daddyState === 'archived'
    )
      return false;
    this.store.transaction(() => {
      if (clarification?.trim()) this.rememberClarification(task, clarification);
      delete task.resourcePause;
      this.restartNativeReview(
        task,
        currentPR,
        draft,
        'The target branch advanced. Reviewing the updated change.',
      );
    });
    return true;
  }
  quotaStoppedJob(task: Task) {
    if (task.state !== 'needs_input' || task.inputRequest || this.store.busy(task.id)) return;
    const job = task.quotaResumeRunId
      ? this.store.job(task.quotaResumeRunId)
      : this.store.jobs(task.id).at(-1);
    if (
      job?.taskId === task.id &&
      (job.generation === task.generation || job.id === task.quotaResumeRunId) &&
      (job.error === task.reason || task.reason === quotaWaitReason) &&
      codexQuotaFailure(job)
    )
      return job;
  }

  async recoverQuotaJob(id: string) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id);
      const job = this.quotaStoppedJob(task);
      if (!job || !this.codexQuota || !task.resumeState || task.pendingFix) return;
      const stoppedAt = job.finishedAt ?? job.createdAt;
      const eligibleGroup = () => {
        const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
        return (
          !group?.deletedAt &&
          !group?.deletion &&
          group?.daddyState !== 'paused' &&
          group?.daddyState !== 'archived'
        );
      };
      if (!eligibleGroup()) return;
      if (this.codexQuota.waiting(job.profile, stoppedAt)) {
        if (task.reason !== quotaWaitReason) this.state(task, 'needs_input', quotaWaitReason);
        return;
      }

      const actionId = job.actionId;
      let step = job;
      let input = job.input;
      let resumeState = task.resumeState;
      if (job.kind === 'chat' && task.resumeState === 'needs_input') {
        const history = this.store.jobs(id);
        const instructions: string[] = [];
        const directRequest = this.store.db.prepare(
          'SELECT 1 FROM operations WHERE id=? AND task_id=? AND request=?',
        );
        let index = history.findIndex((attempt) => attempt.id === job.id);
        for (; index >= 0; index--) {
          const chat = history[index];
          if (
            chat.generation !== job.generation ||
            chat.kind !== 'chat' ||
            !codexQuotaFailure(chat) ||
            !chat.actionId?.startsWith('daddy:')
          )
            break;
          const request = createHash('sha256')
            .update(
              JSON.stringify({
                name: 'message_worker',
                input: { taskId: id, instruction: chat.input },
              }),
            )
            .digest('hex');
          if (!directRequest.get(chat.actionId, task.groupId ?? id, request)) break;
          instructions.unshift(chat.input);
        }
        const earlier = history[index];
        // The older writer sent addressed instructions as conversations over the interrupted fix.
        if (
          instructions.length &&
          earlier?.kind === 'fix' &&
          earlier.generation === job.generation &&
          codexQuotaFailure(earlier)
        ) {
          step = earlier;
          input = [earlier.input, ...instructions].filter(Boolean).join('\n\n');
          resumeState = 'fixing';
        }
      }
      let quotaReview: Job['quotaReview'];
      if (!isTicket(task)) {
        const ref = prRef(task),
          provider = this.provider(ref);
        const pr = await this.broker.readReviewPR(task, provider);
        const stale = () => {
          delete task.quotaResumeRunId;
          delete task.quotaResumeWithCurrentInstructions;
          task.resumeState = resumeState;
          this.state(
            task,
            'needs_input',
            'The PR or review changed while waiting for Codex quota. Inspect the current evidence before resuming.',
          );
        };
        if (!this.quotaTargetMatches(task, step, pr)) {
          stale();
          return;
        }
        const conflictFeedback =
          step.kind === 'fix' && task.fixingMergeConflict
            ? (this.releasedFixFeedback(step) ?? publishedFixFeedback(task, step))
            : undefined;
        if (conflictFeedback) {
          const proof = await this.readConflictFeedback(task, conflictFeedback);
          if (!proof) {
            stale();
            return;
          }
          quotaReview = {
            id: proof.handle.id,
            revision: revisionOf(pr),
            publicationRevision: sameRevision(proof.handle.revision, pr)
              ? undefined
              : revisionOf(proof.handle.revision),
            fingerprint: feedbackFingerprint(proof.snapshot),
          };
        }
        const handle = task.review;
        const usesPublishedFindings =
          (step.kind === 'fix' &&
            !task.fixingMergeConflict &&
            !sameRevision(task.ciRepairRevision, task.revision)) ||
          (step.kind === 'plan' && !!task.reviewRecovery);
        if (step.kind === 'review' || usesPublishedFindings) {
          if (
            !handle ||
            handle.revision.head !== pr.head ||
            (step.kind === 'review' &&
              (!sameRevision(handle.revision, pr) || step.nativeReviewMarker !== handle.marker))
          ) {
            stale();
            return;
          }
          const snapshot = await this.broker.observeReview(task, handle, provider);
          if (!sameRevision(snapshot.revision, handle.revision)) {
            stale();
            return;
          }
          if (step.kind === 'review') {
            if (snapshot.status !== 'draft' || (await this.draftCarryProblem(task, pr, snapshot))) {
              stale();
              return;
            }
            if (handle.authorId && !this.matchesLatestDraftWrites(task, snapshot)) {
              stale();
              return;
            }
            const result = {
              status: 'incomplete' as const,
              checkedHead: pr.head,
              summary: quotaWaitReason,
            };
            // Release recorded findings through the ordinary publication path.
            if (
              eligibleGroup() &&
              !this.codexQuota.waiting(job.profile, stoppedAt) &&
              (await this.stageReviewFindings(task, job, result, pr))
            )
              return;
          } else {
            const recorded = step.kind === 'fix' ? this.releasedFixFeedback(step) : undefined;
            const recovery = task.reviewRecovery;
            const expected =
              step.kind === 'plan'
                ? recovery?.reviewId === handle.id &&
                  sameRevision(recovery.revision, handle.revision) &&
                  recovery.branch === pr.branch &&
                  recovery.targetBranch === pr.targetBranch &&
                  recovery.fingerprint
                : recorded &&
                  recorded.status === 'published' &&
                  sameRevision(recorded.revision, handle.revision) &&
                  feedbackFingerprint(recorded);
            if (
              !hasReleasedReview(task) ||
              snapshot.status !== 'published' ||
              !expected ||
              !publishedFeedbackForFingerprint(task, snapshot, expected) ||
              this.broker.hasUnsettledPublishedWrites(task, handle, snapshot)
            ) {
              stale();
              return;
            }
          }
          quotaReview = {
            id: handle.id,
            revision: revisionOf(pr),
            publicationRevision: sameRevision(handle.revision, pr)
              ? undefined
              : revisionOf(handle.revision),
            fingerprint: feedbackFingerprint(snapshot),
          };
        }
      }
      if (!eligibleGroup() || this.codexQuota.waiting(job.profile, stoppedAt)) return;
      this.store.transaction(() => {
        const useCurrentInstructions = task.quotaResumeWithCurrentInstructions;
        delete task.quotaResumeRunId;
        delete task.quotaResumeWithCurrentInstructions;
        if (step.kind === 'fix' && task.deferredWorkerInstructions?.length) {
          input = [input, ...task.deferredWorkerInstructions.map((instruction) => instruction.text)]
            .filter(Boolean)
            .join('\n\n');
          delete task.deferredWorkerInstructions;
        }
        task.resumeState = resumeState;
        this.state(
          task,
          resumeState,
          'Continuing the interrupted step after Codex quota recovered',
        );
        const retry = this.store.enqueue(task, step.role, step.kind, input, actionId);
        retry.firstAttemptId = step.firstAttemptId ?? step.id;
        retry.admittedPR = step.admittedPR;
        retry.initialConflictBase = step.initialConflictBase;
        if (!useCurrentInstructions) retry.instructions = step.instructions;
        retry.freshContextRetry = step.freshContextRetry;
        retry.timeoutRetry = step.timeoutRetry;
        retry.quotaReview = quotaReview;
        retry.quotaStoppedAt = stoppedAt;
        this.store.saveJob(retry);
        this.store.event(task.id, 'job.quota_resumed', { previousRun: job.id }, retry.id);
      });
    });
  }

  quotaTargetMatches(task: Task, job: Job, pr: PullRequest) {
    const target = job.admittedPR ?? task.pr;
    if (!sameRevision(job.admittedPR ?? task.revision, pr)) return false;
    if (target?.targetCloneUrl !== pr.targetCloneUrl) return false;
    if (job.kind === 'verify_merge')
      return (
        pr.state === 'merged' &&
        !!pr.mergeCommit &&
        pr.mergeCommit === target?.mergeCommit &&
        sameOpenTarget(target, { ...pr, state: 'open' })
      );
    if (!sameOpenTarget(target, pr)) return false;
    // The usual step admission still runs. Readiness is required for merge repair.
    if (pr.draft === true)
      return target?.draft === true && !(job.kind === 'fix' && task.fixingMergeConflict);
    return task.ref.provider !== 'github' || pr.draft === false;
  }

  async checkQuotaReview(task: Task, job: Job, pr: PullRequest, observed?: ReviewSnapshot) {
    const expected = job.quotaReview;
    if (!expected) return;
    if (job.kind === 'fix' && task.fixingMergeConflict) return this.checkConflictFix(task, job, pr);
    const handle = task.review;
    if (
      handle?.id === expected.id &&
      sameRevision(handle.revision, expected.publicationRevision ?? expected.revision) &&
      sameRevision(expected.revision, pr) &&
      this.quotaTargetMatches(task, job, pr)
    ) {
      const snapshot =
        observed ?? (await this.broker.observeReview(task, handle, this.provider(prRef(task))));
      if (
        snapshot.status === (job.kind === 'review' ? 'draft' : 'published') &&
        sameRevision(snapshot.revision, handle.revision) &&
        feedbackFingerprint(snapshot) === expected.fingerprint &&
        (job.kind === 'review' || !this.broker.hasUnsettledPublishedWrites(task, handle, snapshot))
      )
        return;
    }
    throw new AppError('stale_revision', quotaReviewChanged);
  }

  async retryInterruptedStep(id: string) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id);
      if (this.quotaStoppedJob(task)) return;
      if (
        task.state !== 'needs_input' ||
        !task.groupId ||
        task.ref.provider !== 'github' ||
        this.store.busy(id)
      )
        return;
      const group = this.store.getGroup(task.groupId);
      if (
        group.deletedAt ||
        group.deletion ||
        group.daddyState === 'paused' ||
        group.daddyState === 'archived'
      )
        return;
      if (this.reviewWaitingForResources(task) || (await this.resumeReviewAfterResourcePause(task)))
        return;
      const job = this.store.jobs(id).at(-1);
      if (!job || job.groupGeneration !== group.generation) return;
      if (task.partialReview) {
        if (
          task.partialReview.runId === job.id &&
          task.resumeState === 'awaiting_publication' &&
          restartInterrupted(task, job)
        )
          this.state(
            task,
            'awaiting_publication',
            'Publishing recorded findings from an incomplete review',
          );
        return;
      }
      const producer =
        task.inputRequest?.generation === task.generation
          ? this.store.jobs(id).find(({ id }) => id === task.inputRequest?.runId)
          : job;
      if (
        producer?.kind === 'review' &&
        producer.groupGeneration === group.generation &&
        producer.generation === task.generation &&
        (!producer.nativeReviewMarker || producer.nativeReviewMarker === task.review?.marker) &&
        task.resumeState === 'reviewing'
      ) {
        const reply =
          producer.status === 'completed'
            ? this.recordedInputReply(task, producer)
            : producer.status === 'failed' &&
                producer.error === task.reason &&
                task.revision &&
                !['stale_revision', 'run_cancelled'].includes(producer.errorCode ?? '')
              ? {
                  structured: true,
                  result: {
                    status: 'incomplete' as const,
                    checkedHead: task.revision.head,
                    summary: task.reason,
                    question: '',
                  },
                }
              : undefined;
        const result = reply?.result;
        if (
          reply &&
          result &&
          result.checkedHead === task.revision?.head &&
          result.status !== 'completed' &&
          matchesRecordedReplyText(
            task.reason,
            result.question || result.summary,
            reply.structured,
          ) &&
          (await this.stageReviewFindings(
            task,
            producer,
            result,
            await this.broker.readReviewPR(task),
          ))
        )
          return;
      }
      const previous = task.ticketRepository;
      const movedBase =
        job.kind === 'review' &&
        job.status === 'cancelled' &&
        job.generation + 1 === task.generation &&
        (task.reason === staleNativeDraft ||
          task.reason === draftInspectionRequired ||
          task.reason === draftSyncPending) &&
        !!task.review &&
        task.review.revision.head === task.revision?.head &&
        task.review.revision.base !== task.revision.base &&
        !!previous &&
        previous.branch === task.pr?.branch &&
        previous.baseBranch === task.pr.targetBranch &&
        previous.cloneUrl === task.pr.cloneUrl;
      const waitingForSync =
        task.reason === draftSyncPending &&
        job.kind === 'review' &&
        job.status === 'failed' &&
        (job.generation === task.generation ||
          (job.error === interruptedByRestart && job.generation + 1 === task.generation));
      const restarted =
        restartInterrupted(task, job) || (waitingForSync && job.error === interruptedByRestart);
      if (
        !movedBase &&
        !restarted &&
        (job.status !== 'failed' || job.generation !== task.generation)
      )
        return;
      const quota = job.errorCode === 'github_rate_limit' || legacyQuotaRead(job.error);
      if (
        quota &&
        job.error &&
        job.kind === 'fix' &&
        task.resumeState === 'awaiting_push' &&
        task.pendingFix &&
        task.pendingAuthorHead &&
        task.reason === `Saved fix ${task.pendingAuthorHead} is preserved. ${job.error}`
      ) {
        const pr = await this.broker.readReviewPR(task);
        if (await this.checkSavedFix(task, pr))
          this.state(task, 'awaiting_push', 'Author saved the fixes; sending them to the PR');
        return;
      }
      if (
        (!movedBase && task.resumeState !== 'reviewing') ||
        job.kind !== 'review' ||
        !task.review ||
        task.pendingFix ||
        (!movedBase && !waitingForSync && job.error !== task.reason)
      )
        return;
      const context =
        job.profile?.engine === 'codex' &&
        !job.freshContextRetry &&
        (job.errorCode === 'context_window_exceeded' ||
          (job.error?.startsWith('AppError: Codex turn failed: {') &&
            job.error.includes('"codexErrorInfo":"contextWindowExceeded"')));
      const timeout = job.errorCode === 'run_timeout' && !job.timeoutRetry;
      const staleStart =
        job.errorCode === 'stale_revision' &&
        job.error ===
          'AppError: The PR changed before the queued job started. Reconcile and review the new revision.';
      if (
        !quota &&
        !restarted &&
        !movedBase &&
        !staleStart &&
        !((context || timeout) && autoMergeEnabled(this.store, task))
      )
        return;
      const ref = prRef(task),
        provider = this.provider(ref);
      const [pr, draft] = await Promise.all([
        this.broker.readReviewPR(task, provider),
        this.broker.readObservedReview(task, task.review, task.snapshot, provider),
      ]);
      if (
        !sameOpenTarget(task.pr, pr) ||
        pr.draft !== false ||
        pr.head !== task.revision?.head ||
        pr.head !== task.review.revision.head ||
        draft.status !== 'draft' ||
        draft.revision.head !== pr.head
      ) {
        if (!context)
          this.state(
            task,
            'needs_input',
            'The PR or native draft changed. Inspect the interrupted review.',
          );
        return;
      }
      if (restarted || waitingForSync || !sameRevision(task.review.revision, pr)) {
        const problem = await this.draftCarryProblem(task, pr, draft);
        if (problem) {
          if ((!context || problem === draftSyncPending) && task.reason !== problem)
            this.state(task, 'needs_input', problem);
          return;
        }
      }
      const currentGroup = this.store.getGroup(task.groupId);
      if (
        currentGroup.generation !== job.groupGeneration ||
        currentGroup.deletedAt ||
        currentGroup.deletion ||
        currentGroup.daddyState === 'paused' ||
        currentGroup.daddyState === 'archived' ||
        (!quota && !restarted && !movedBase && !staleStart && !autoMergeEnabled(this.store, task))
      )
        return;
      this.store.transaction(() => {
        if (
          context &&
          currentGroup.reviewerThreadId &&
          currentGroup.reviewerThreadId === job.threadId
        ) {
          currentGroup.reviewerThreadId = undefined;
          this.store.saveGroup(currentGroup);
        }
        if (restarted && this.draftHasWork(task.review!, draft))
          task.draftRecheck = { commentIds: draft.comments.map((comment) => comment.id) };
        this.restartNativeReview(
          task,
          pr,
          draft,
          context
            ? 'Reviewer context was full. Restarting the independent review.'
            : 'Continuing the independent review on the verified PR head',
          {
            freshContextRetry: job.freshContextRetry || !!context,
            timeoutRetry: job.timeoutRetry || timeout,
          },
        );
      });
    });
  }

  async reconcile(id: string) {
    return this.lock(id, () => this.reconcileLocked(id));
  }
  async publicationRevisionApplies(task: Task, revision: Revision, pr: PullRequest) {
    return (
      sameReviewTarget(task.pr, pr) &&
      (sameRevision(revision, pr) ||
        (revision.head === pr.head &&
          revision.base !== pr.base &&
          (await this.provider(prRef(task)).targetAdvanced?.(
            prRef(task),
            revision.base,
            pr.base,
          )) === true))
    );
  }

  heldMergeReviewId(task: Task) {
    // Older queued verifications used the draft admission field on an already merged PR.
    return task.mergedReviewId ?? (task.pr?.state === 'merged' ? task.reviewAdmission : undefined);
  }

  private resumingMergeVerification(task: Task) {
    if (task.mergeVerificationActive || this.heldMergeReviewId(task)) return true;
    // Previously, a no-review verification only left its kind in the job journal.
    return (
      task.pr?.state === 'merged' &&
      ['reviewing', 'awaiting_checks', 'awaiting_plan_approval'].includes(task.resumeState ?? '') &&
      this.store.jobs(task.id).at(-1)?.kind === 'verify_merge'
    );
  }

  private attachedMergeReview(task: Task) {
    const handle = task.review;
    return handle && this.broker.hasReviewObservation(task, handle) ? handle : undefined;
  }

  private archivedReviewSource(task: Task) {
    const handle = task.previousPublishedReview;
    return handle && handle.id === task.mergeVerificationRequest?.sourceReviewId
      ? handle
      : undefined;
  }

  followsMergeDuringReviewRetry(task: Task) {
    return (
      (task.mergeVerificationRequest?.kind === 'retry' &&
        (!!task.reviewAdmission || !!this.archivedReviewSource(task))) ||
      !!(task.draftStart?.retry && task.draftStart.previousPublishedReview)
    );
  }

  async readHeldPublication(
    task: Task,
    observed: PullRequest,
    snapshot?: ReviewSnapshot,
    allowMerge = false,
  ) {
    const handle = task.review;
    if (
      !handle?.authorId ||
      handle.id !==
        (observed.state === 'merged'
          ? (this.heldMergeReviewId(task) ?? task.reviewAdmission)
          : task.reviewAdmission)
    )
      throw new AppError('draft_changed', draftInspectionRequired);
    return this.readOriginalPublication(
      task,
      observed,
      handle,
      task.snapshot,
      snapshot,
      allowMerge,
    );
  }

  private async readOriginalPublication(
    task: Task,
    observed: PullRequest,
    handle: ReviewHandle,
    previous?: ReviewSnapshot,
    snapshot?: ReviewSnapshot,
    allowMerge = false,
  ) {
    if (!sameReviewTarget(task.pr, observed) || this.broker.draftBlocksReview(task, observed))
      throw new AppError('draft_changed', draftInspectionRequired);
    const ref = prRef(task);
    const provider = this.provider(ref);
    const owner = await this.broker.readReviewAccount(task, provider);
    const legacy =
      (!provider.reviewAccount || !handle.authorId) &&
      !this.broker.hasReviewObservation(task, handle);
    if (!legacy && (!owner || owner !== handle.authorId))
      throw new AppError('draft_changed', draftInspectionRequired);
    const native =
      snapshot ??
      (legacy
        ? await this.broker.readPublishedFindings(
            task,
            handle,
            this.broker.recordedFindings(task, handle, true),
          )
        : await this.broker.readReviewObservation(task, handle, previous, provider));
    assertReviewNotDismissed(native);
    if ((await this.broker.readReviewAccount(task, this.provider(ref))) !== owner)
      throw new AppError('draft_changed', draftInspectionRequired);
    const unchangedDraft =
      !!owner &&
      observed.state === 'merged' &&
      this.initialDraftMatches({ ...task, review: handle }, native, owner);
    if (
      (native.status !== 'published' && !unchangedDraft) ||
      (handle.authorId && native.authorId !== handle.authorId) ||
      !(await this.publicationRevisionApplies(task, native.revision, observed))
    )
      throw new AppError('draft_changed', draftInspectionRequired);
    const pr = await this.broker.readReviewPR(task, provider);
    await this.retainObservedMerge(task, observed, pr);
    const merged =
      allowMerge &&
      observed.state === 'open' &&
      pr.state === 'merged' &&
      !!pr.mergeCommit &&
      (await this.publicationRevisionApplies(task, native.revision, pr));
    if (
      !sameReviewTarget(observed, pr) ||
      (!merged && !sameRevision(observed, pr)) ||
      (!merged &&
        (pr.state !== observed.state ||
          (pr.mergeCommit !== observed.mergeCommit &&
            !(observed.state === 'merged' && !observed.mergeCommit && pr.mergeCommit)))) ||
      pr.state === 'closed' ||
      this.broker.draftBlocksReview(task, pr, observed)
    )
      throw new AppError('draft_changed', draftInspectionRequired);
    if (pr.state === 'merged' && task.review?.id === handle.id)
      await this.broker.reconcilePublicationAfterMerge(task, native);
    return { snapshot: native, pr };
  }

  excludeChangedHistoricalFeedback(task: Task, pr: PullRequest) {
    const isCurrent = (snapshot: ReviewSnapshot) => {
      if (snapshot.status !== 'published' || snapshot.revision.head === pr.head) return true;
      const handle = identifyPublishedFeedback(this.store, task, snapshot);
      if (
        !handle ||
        this.store.setting(historicalPublicationChangeKey(task, pr, handle, snapshot)) !== true
      )
        return true;
      const archive = 'review.archive:' + task.id + ':' + handle.id;
      if (!this.store.setting(archive)) this.store.setSetting(archive, snapshot);
      return false;
    };
    for (const field of ['feedback', 'sourcePublishedFeedback', 'snapshot'] as const) {
      const snapshot = task[field];
      if (snapshot && !isCurrent(snapshot)) delete task[field];
    }
    if (task.earlierPublishedFeedback)
      task.earlierPublishedFeedback = task.earlierPublishedFeedback.filter(isCurrent);
  }

  async readPreviousPublication(task: Task, pr: PullRequest, allowMerge = false) {
    const handle = task.previousPublishedReview;
    if (!handle || handle.id === task.review?.id) return;
    // A verified submission changes the head. Its historical feedback remains context,
    // and only the publication on the pinned head is applicable as a live review.
    if (handle.revision.head !== pr.head) return;
    const archived = this.store.setting<ReviewSnapshot>(
      'review.archive:' + task.id + ':' + handle.id,
    );
    return this.readOriginalPublication(
      task,
      pr,
      handle,
      archived ?? task.feedback,
      undefined,
      allowMerge,
    );
  }

  private async readEarlierPublications(task: Task, pr: PullRequest) {
    const currentSource = task.previousPublishedReview;
    if (!currentSource || currentSource.revision.head !== pr.head)
      return { pr, snapshots: [] as ReviewSnapshot[] };
    const handles = new Map(
      (task.earlierPublishedReviews ?? []).map((handle) => [handle.id, handle]),
    );
    const archivePrefix = 'review.archive:' + task.id + ':';
    const journalPrefix = 'daddyloop:' + task.id + ':';
    const sourceReceipt = this.store.db
      .prepare(
        "SELECT rowid AS sequence FROM operations WHERE task_id=? AND id=? AND status='done'",
      )
      .get(task.id, currentSource.marker);
    if (sourceReceipt) {
      // Before earlierPublishedReviews existed, the confirmed creation receipt
      // and the archive were saved under the same native ID in a single task.
      const rows = this.store.db
        .prepare(
          "SELECT id, result FROM operations WHERE task_id=? AND status='done' AND rowid<? AND id GLOB ? ORDER BY rowid",
        )
        .all(task.id, sourceReceipt.sequence, journalPrefix + '*');
      for (const row of rows) {
        const handle = JSON.parse(String(row.result)) as ReviewHandle | null;
        if (
          !handle?.id ||
          !/^\d+$/.test(handle.id) ||
          handle.marker !== row.id ||
          handle.revision?.head !== pr.head ||
          handle.authorId !== currentSource.authorId ||
          !/^\d+:\d+$/.test(handle.marker.slice(journalPrefix.length))
        )
          continue;
        const archive = this.store.setting<ReviewSnapshot>(archivePrefix + handle.id);
        if (
          archive?.status === 'published' &&
          archive.authorId === handle.authorId &&
          sameRevision(archive.revision, handle.revision)
        )
          handles.set(handle.id, handle);
      }
    }
    const snapshots: ReviewSnapshot[] = [];
    let latest = pr;
    for (const handle of handles.values()) {
      if (
        handle.revision.head !== pr.head ||
        handle.id === currentSource.id ||
        handle.id === task.review?.id
      )
        continue;
      const archive = this.store.setting<ReviewSnapshot>(archivePrefix + handle.id);
      const publication = await this.readOriginalPublication(task, latest, handle, archive);
      latest = publication.pr;
      snapshots.push(publication.snapshot);
    }
    return { pr: latest, snapshots };
  }

  private reviewedPublication(task: Task) {
    if (task.reviewedDraft) return task.reviewedDraft;
    const saved = this.store.db
      .prepare(
        `SELECT data FROM events WHERE task_id=? AND type='review.published'
        AND json_extract(data, '$.reviewId')=? ORDER BY id DESC LIMIT 1`,
      )
      .get(task.id, task.review?.id ?? '');
    const snapshot =
      saved && (JSON.parse(String(saved.data)) as { snapshot?: ReviewSnapshot }).snapshot;
    if (snapshot && sameRevision(snapshot.revision, task.revision)) return snapshot;
    if (task.review && this.broker.matchesPublishedDraft(task.review, task.snapshot))
      return task.snapshot;
    if (task.snapshot?.status === 'draft') return task.snapshot;
  }

  private async recheckReviewPR(task: Task, observed: PullRequest, allowMerge = false) {
    const latest = await this.broker.readReviewPR(task);
    await this.retainObservedMerge(task, observed, latest);
    if (
      allowMerge &&
      observed.state === 'open' &&
      latest.state === 'merged' &&
      !!latest.mergeCommit &&
      !latest.draft &&
      latest.head === observed.head &&
      sameReviewTarget(observed, latest)
    )
      return latest;
    if (
      !sameReviewTarget(observed, latest) ||
      !sameRevision(observed, latest) ||
      observed.state !== latest.state ||
      (latest.state === 'open' && this.hasObservedMerge(task)) ||
      (observed.mergeCommit !== latest.mergeCommit &&
        !(observed.state === 'merged' && !observed.mergeCommit && latest.mergeCommit)) ||
      this.broker.draftBlocksReview(task, latest, observed) ||
      (latest.draft &&
        task.reviewLimitResume &&
        !this.matchesReviewLimitRevision(task, latest, task.reviewLimitResume.revision))
    )
      throw new AppError('draft_changed', draftInspectionRequired);
    return latest;
  }

  private reviewedLegacySources(task: Task, publications: ReviewSnapshot[]) {
    const accepted = this.store
      .jobs(task.id)
      .findLast(
        (job) =>
          job.kind === 'review' &&
          job.status === 'completed' &&
          job.generation === task.generation &&
          job.nativeReviewMarker === task.review?.marker,
      );
    if (!task.reviewFinished || !accepted?.startedAt) return false;
    const rows = this.store.db
      .prepare(
        `SELECT type,data FROM events WHERE task_id=? AND run_id=? AND at>=?
         AND type IN ('tool.started','tool.completed','tool.failed')
         AND json_extract(data, '$.tool')='read_source_review' ORDER BY id`,
      )
      .all(task.id, accepted.id, accepted.startedAt);
    type SourceRead = {
      publication: number;
      commentId?: string;
      offset?: number;
      list?: boolean;
      location?: unknown;
      markdown?: string;
      nextOffset?: number | null;
    };
    const sourceKey = (read: SourceRead) =>
      JSON.stringify([read.publication, read.commentId, !!read.list]);
    type PendingRead = {
      offsets: number[];
      count: number;
      replies: SourceRead[];
      rangeFailures: number;
    };
    const pending = new Map<string, PendingRead>();
    let unassignedFailures = 0;
    let unassignedRangeFailures = 0;
    const pages = new Map<string, Map<number, SourceRead>>();
    const accountForRanges = (key: string, call: PendingRead) => {
      const sameOffset = call.offsets.every((offset) => offset === call.offsets[0]);
      // A failure cannot make the offset ambiguous when every request used the same offset.
      if (
        !call.replies.length ||
        (!sameOffset && call.replies.length + call.rangeFailures !== call.offsets.length)
      )
        return;
      const { publication, commentId } = call.replies[0];
      const snapshot = publications[publication - 1];
      const body = commentId
        ? snapshot?.comments.find((comment) => comment.id === commentId)?.body
        : snapshot?.body;
      if (body === undefined) return;
      const offsets = [...call.offsets];
      const paired = new Map<number, SourceRead>();
      for (const reply of call.replies) {
        const part = reply.markdown!;
        const end = reply.nextOffset ?? body.length;
        const offset = end - part.length;
        const requested = offsets.indexOf(offset);
        if (requested === -1 || part.includes('[REDACTED]') || body.slice(offset, end) !== part)
          return;
        offsets.splice(requested, 1);
        paired.set(offset, reply);
      }
      // A range failure at an otherwise valid offset cannot explain this set of replies.
      if (!sameOffset && offsets.some((offset) => offset <= body.length)) return;
      const chunks = pages.get(key) ?? new Map<number, SourceRead>();
      for (const [offset, reply] of paired) chunks.set(offset, reply);
      pages.set(key, chunks);
    };
    for (const row of rows) {
      const event = JSON.parse(String(row.data)) as {
        arguments?: SourceRead;
        result?: SourceRead;
        error?: string;
      };
      if (row.type === 'tool.started' && event.arguments) {
        const key = sourceKey(event.arguments);
        const offset = event.arguments.offset ?? 0;
        const call = pending.get(key);
        if (call) {
          call.count++;
          call.offsets.push(offset);
        } else pending.set(key, { offsets: [offset], count: 1, replies: [], rangeFailures: 0 });
      } else if (row.type === 'tool.failed') {
        const rangeFailure =
          event.error === 'AppError: Choose a publication, comment and offset from this review.';
        if (pending.size === 1 && !unassignedFailures) {
          for (const [key, call] of pending) {
            if (rangeFailure) call.rangeFailures++;
            if (--call.count === 0) {
              pending.delete(key);
              accountForRanges(key, call);
            }
          }
        } else if (pending.size) {
          unassignedFailures++;
          if (rangeFailure) unassignedRangeFailures++;
        }
      } else if (row.type === 'tool.completed' && event.result) {
        const markdown = typeof event.result.markdown === 'string';
        const key = sourceKey({ ...event.result, list: !markdown });
        const call = pending.get(key);
        if (!call) continue;
        if (--call.count === 0) pending.delete(key);
        if (markdown) {
          call.replies.push(event.result);
          if (call.count === 0) accountForRanges(key, call);
        }
      }
      if (
        unassignedFailures &&
        [...pending.values()].reduce((total, call) => total + call.count, 0) === unassignedFailures
      ) {
        for (const [key, call] of pending) {
          if (unassignedFailures === unassignedRangeFailures) call.rangeFailures += call.count;
          accountForRanges(key, call);
        }
        pending.clear();
        unassignedFailures = unassignedRangeFailures = 0;
      }
    }
    const matches = (key: string, body: string, location?: unknown) => {
      const chunks = [...(pages.get(key) ?? [])].sort(([first], [second]) => first - second);
      let covered = 0;
      for (const [offset, chunk] of chunks) {
        if (offset > covered) return false;
        if (
          typeof chunk.markdown !== 'string' ||
          // Logs can contain masked values instead of the bytes delivered to the agent.
          JSON.stringify(chunk).includes('[REDACTED]') ||
          !isDeepStrictEqual(chunk.location ?? undefined, location)
        )
          continue;
        const end = offset + chunk.markdown.length;
        if (body.slice(offset, end) !== chunk.markdown) continue;
        if (chunk.nextOffset === null && end === body.length) return true;
        if (chunk.nextOffset === end && end > offset && end < body.length)
          covered = Math.max(covered, end);
      }
      return false;
    };
    return publications.every((snapshot, index) => {
      const publication = index + 1;
      const observedIds = [...pages.keys()]
        .map((key) => JSON.parse(key) as [number, string | null])
        .filter(([ordinal, id]) => ordinal === publication && id !== null);
      return (
        matches(sourceKey({ publication }), snapshot.body) &&
        observedIds.length === snapshot.comments.length &&
        snapshot.comments.every((comment) =>
          matches(
            sourceKey({ publication, commentId: comment.id }),
            comment.body,
            comment.location,
          ),
        )
      );
    });
  }

  async confirmOpenReviewSources(task: Task, pr: PullRequest) {
    this.excludeChangedHistoricalFeedback(task, pr);
    const handle = task.review;
    const tracked = handle && this.broker.hasReviewObservation(task, handle);
    const stale =
      tracked &&
      (this.broker.draftBlocksReview(task, pr) ||
        !sameReviewTarget(task.pr, pr) ||
        !sameRevision(task.revision, pr));
    if (stale) throw new AppError('draft_changed', draftInspectionRequired);
    const source = task.previousPublishedReview;
    const missingReviewedSource =
      !task.sourcePublishedFeedback &&
      source &&
      source.revision.head === pr.head &&
      sameRevision(task.revision, pr) &&
      handle &&
      task.feedback?.status === 'published' &&
      task.feedback.body.includes(tag(handle.marker));
    const baseline = task.sourcePublishedFeedback ?? task.feedback;
    const current =
      tracked && task.reviewFinished
        ? await this.broker.readAttachedReview(task, handle, task.snapshot)
        : undefined;
    const expected = this.reviewedPublication(task);
    const sameCurrent =
      !current ||
      (expected &&
        !current.dismissed &&
        current.body === expected.body &&
        isDeepStrictEqual(
          current.comments.map(reviewFindingDigest).sort(),
          expected.comments.map(reviewFindingDigest).sort(),
        ));
    const previous = await this.readPreviousPublication(task, pr);
    const earlier = await this.readEarlierPublications(task, previous?.pr ?? pr);
    const checked = tracked ? await this.recheckReviewPR(task, earlier.pr) : pr;
    if (checked.state === 'open') this.broker.assertOpenReview(task);
    const sameSources = missingReviewedSource
      ? !!previous && this.reviewedLegacySources(task, [...earlier.snapshots, previous.snapshot])
      : (!previous || isDeepStrictEqual(baseline, JSON.parse(JSON.stringify(previous.snapshot)))) &&
        isDeepStrictEqual(
          task.earlierPublishedFeedback ?? [],
          JSON.parse(JSON.stringify(earlier.snapshots)),
        );
    if (sameCurrent && sameSources) {
      if (missingReviewedSource && previous) {
        task.sourcePublishedFeedback = JSON.parse(
          JSON.stringify(previous.snapshot),
        ) as ReviewSnapshot;
        task.earlierPublishedFeedback = JSON.parse(
          JSON.stringify(earlier.snapshots),
        ) as ReviewSnapshot[];
        this.store.saveTask(task);
      }
      return checked;
    }
    if (current) task.snapshot = current;
    if (previous) {
      task.sourcePublishedFeedback = previous.snapshot;
      this.setFeedback(task, previous.snapshot, task.previousPublishedReview);
    }
    task.earlierPublishedFeedback = earlier.snapshots;
    task.reviewFinished = false;
    this.state(
      task,
      'needs_input',
      'The published review changed during verification. Retry with the current findings.',
    );
    return false;
  }

  private mergeEvidence(task: Task, saved: PullRequest) {
    const key =
      'merge.observation:' +
      JSON.stringify([
        task.id,
        prRef(task),
        saved.branch,
        saved.targetBranch,
        saved.cloneUrl,
        saved.targetCloneUrl,
        saved.head,
      ]);
    const evidence = this.store.setting<{
      observed: PullRequest;
      confirmed?: PullRequest;
      confirmedBases?: string[];
      pending?: PullRequest[];
    }>(key);
    const legacy = evidence
      ? []
      : this.store.db
          .prepare('SELECT value FROM settings WHERE key GLOB ?')
          .all('merge.observed:' + task.id + ':*')
          .map((row) => JSON.parse(String(row.value)) as PullRequest)
          .filter((observed) => sameReviewTarget(saved, observed) && observed.head === saved.head);
    const observed = evidence ? (evidence.pending ?? [evidence.observed]) : legacy;
    return { key, evidence, observed };
  }

  hasObservedMerge(task: Task) {
    if (!task.pr || task.ref.provider !== 'github') return false;
    const { evidence, observed } = this.mergeEvidence(task, task.pr);
    return (
      task.pr.state === 'merged' ||
      !!evidence ||
      observed.length > 0 ||
      !!this.broker.observedMerge(task)
    );
  }

  async conflictingObservedMerge(task: Task, pr: PullRequest, observeOnly = false) {
    const saved = task.pr;
    if (!saved) return false;
    const { key, evidence, observed } = this.mergeEvidence(task, saved);
    const confirmed = evidence?.confirmed;
    const raw = this.broker.observedMerge(task);
    const deferred = task.draftStart?.mergeVerification;
    const commits = new Set(
      [
        saved.state === 'merged' ? saved.mergeCommit : undefined,
        confirmed?.mergeCommit,
        evidence?.observed.mergeCommit,
        ...observed.map((entry) => entry.mergeCommit),
      ].filter(Boolean),
    );
    if (commits.size > 1) return true;
    const observedTarget = !!raw && raw.head === saved.head && sameReviewTarget(saved, raw);
    // Any merge invalidates a stale open response. A merge of a different target
    // must still reach the caller's normal head and target checks.
    if (pr.state !== 'merged' || pr.draft || !sameReviewTarget(saved, pr) || pr.head !== saved.head)
      return (
        saved.state === 'merged' ||
        !!evidence ||
        !!observed.length ||
        (pr.state === 'merged' ? observedTarget : !!raw)
      );
    // A partial response blocks writes, but cannot supersede a complete merge observation.
    const confirmedCommit = commits.values().next().value;
    if (!confirmedCommit && raw && !observedTarget) return true;
    const knownCommit = confirmedCommit ?? raw?.mergeCommit;
    if (
      (knownCommit && knownCommit !== pr.mergeCommit) ||
      (deferred &&
        (deferred.mergeCommit !== pr.mergeCommit ||
          (!deferred.mergeCommit && !sameRevision(deferred, pr))))
    )
      return true;

    // The deferred request was pinned only after confirming its base. Later
    // confirmations already include that base, so they can be reused here.
    const baseline = confirmed ?? deferred ?? saved;
    const covered = new Set(
      confirmed?.mergeCommit === pr.mergeCommit ? evidence?.confirmedBases : undefined,
    );
    const rawBases = this.broker.observedMergeBases(task, pr);
    const pendingBases = rawBases.filter((base) => base !== pr.base && !covered.has(base));
    const pending = observed.filter((entry) => !sameRevision(entry, baseline));
    if (!sameRevision(pr, baseline) && !pending.some((entry) => sameRevision(entry, pr)))
      pending.push(pr);
    // Record the new base before any comparison, even if an earlier base still
    // needs reconciliation. Only a response that covers every observation may proceed.
    const observation = {
      observed: pr,
      confirmed,
      confirmedBases: evidence?.confirmedBases,
      pending,
    };
    this.store.setSetting(key, observation);
    if (
      observeOnly ||
      (task.state === 'awaiting_merge' &&
        !pendingBases.length &&
        !deferred &&
        !task.previousPublishedReview &&
        (!task.review || !this.broker.hasReviewObservation(task, task.review)))
    )
      return false;
    const priorRevisions: Revision[] = [baseline, ...pending];
    for (const base of pendingBases)
      if (!priorRevisions.some((prior) => prior.base === base))
        priorRevisions.push({ head: pr.head, base, start: base });
    for (const prior of priorRevisions) {
      if (!sameRevision(prior, pr) && !(await this.publicationRevisionApplies(task, prior, pr)))
        return true;
    }
    if (saved.state === 'merged' && !pr.mergeCommit && !sameRevision(saved, pr)) return true;

    // A worker can record another observation during the ancestry reads.
    if (
      !isDeepStrictEqual(this.store.setting(key), JSON.parse(JSON.stringify(observation))) ||
      !isDeepStrictEqual(this.broker.observedMergeBases(task, pr), rawBases)
    )
      return true;
    this.store.setSetting(key, {
      observed: pr,
      confirmed: pr,
      confirmedBases: [...new Set([...covered, ...rawBases])],
      pending: [],
    });
    return false;
  }

  private hasUncheckedMergeBases(task: Task, pr: PullRequest) {
    if (task.ref.provider !== 'github') return false;
    const bases = this.broker.observedMergeBases(task, pr);
    if (bases.every((base) => base === pr.base)) return false;
    const { evidence } = this.mergeEvidence(task, pr);
    return bases.some(
      (base) =>
        base !== pr.base &&
        !(
          evidence?.confirmed &&
          sameMergedRevision(evidence.confirmed, pr) &&
          evidence.confirmedBases?.includes(base)
        ),
    );
  }

  private async retainObservedMerge(task: Task, observed: PullRequest, pr: PullRequest) {
    if (
      pr.state !== 'merged' ||
      pr.draft ||
      !sameReviewTarget(observed, pr) ||
      (task.pr?.state === 'merged' && task.pr.mergeCommit && task.pr.mergeCommit !== pr.mergeCommit)
    )
      return;
    if (await this.conflictingObservedMerge(task, pr, true)) return;
    if (task.state !== 'awaiting_merge' || !sameRevision(observed, pr)) return;
    task.pr = pr;
    this.store.saveTask(task);
  }

  async acceptObservedMerge(task: Task, pr: PullRequest) {
    if (!sameReviewTarget(task.pr, pr))
      throw new AppError('draft_changed', draftInspectionRequired);
    const tracked = task.review && this.broker.hasReviewObservation(task, task.review);
    const reverify = tracked && !sameRevision(task.revision, pr);
    if (reverify && !(await this.publicationRevisionApplies(task, task.revision!, pr)))
      throw new AppError('draft_changed', draftInspectionRequired);
    // Keep confirmed terminal state even if the following publication read is interrupted.
    task.pr = pr;
    this.store.saveTask(task);
    if (reverify) {
      await this.queueMergeVerification(task, pr);
      return false;
    }
    if (tracked) {
      const current = await this.confirmOpenReviewSources(task, pr);
      if (!current) return false;
      if (current.checks !== 'passing' || !current.mergeCommit) {
        this.waitOnMergedRevision(task, current);
        return false;
      }
      if (!(await this.completedReviewFindingsCurrent(task))) {
        this.waitOnMergedRevision(
          task,
          current,
          'Published findings need verification on the merged revision.',
        );
        return false;
      }
      task.pr = current;
      return true;
    }
    const checked = await this.recheckReviewedMerge(task, pr);
    if (!checked.pr) {
      this.state(task, 'needs_input', checked.reason);
      return false;
    }
    task.pr = checked.pr;
    if (checked.reason || checked.checkpoint !== this.broker.findingCheckpoint(task.id)) {
      this.state(
        task,
        'needs_input',
        checked.reason ?? 'Published findings changed. Verify the merged result again.',
      );
      return false;
    }
    if (checked.pr.checks !== 'passing') {
      this.waitOnMergedRevision(task, checked.pr);
      return false;
    }
    return true;
  }

  async refreshOpenReviewSources(job: Job) {
    return this.lock(job.taskId, async () => {
      const task = this.store.getTask(job.taskId);
      const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
      if (
        task.generation !== job.generation ||
        task.state !== 'reviewing' ||
        group?.generation !== job.groupGeneration ||
        !this.currentReviewStart(task)
      )
        return false;
      const handle = task.review;
      const tracked = handle && this.broker.hasReviewObservation(task, handle);
      if (!tracked && !task.previousPublishedReview) return true;
      const pr = await this.broker.readReviewPR(task);
      if (
        !sameOpenTarget(task.pr, pr) ||
        !sameReviewTarget(task.pr, pr) ||
        !sameRevision(task.revision, pr) ||
        this.broker.draftBlocksReview(task, pr)
      )
        throw new AppError('draft_changed', draftInspectionRequired);
      const confirmDraft = async (target: ReviewHandle) => {
        const draft = await this.broker.readAttachedReview(task, target, task.snapshot);
        const changed = !isDeepStrictEqual(task.snapshot, JSON.parse(JSON.stringify(draft)));
        if (
          draft.status !== 'draft' ||
          (changed && this.draftHasWork(target, draft) && !this.recordedDraft(task, draft))
        ) {
          task.snapshot = draft;
          this.state(task, 'needs_input', draftInspectionRequired);
          return false;
        }
        task.snapshot = draft;
        return true;
      };
      if (tracked) {
        if (!(await confirmDraft(handle))) return false;
        if (needsReviewChecks(task, pr)) {
          this.parkReviewForCI(task, job, pr);
          return false;
        }
      }
      const previous = await this.readPreviousPublication(task, pr);
      const earlier = await this.readEarlierPublications(task, previous?.pr ?? pr);
      if (
        !this.currentReviewStart(task) ||
        (task.groupId && this.store.getGroup(task.groupId).generation !== job.groupGeneration)
      )
        return false;
      const latest = tracked ? await this.recheckReviewPR(task, earlier.pr) : earlier.pr;
      if (tracked && !(await confirmDraft(handle))) return false;
      this.broker.assertOpenReview(task);
      if (needsReviewChecks(task, latest)) {
        this.parkReviewForCI(task, job, latest);
        return false;
      }
      this.excludeChangedHistoricalFeedback(task, latest);
      if (previous) {
        task.sourcePublishedFeedback = previous.snapshot;
        this.setFeedback(task, previous.snapshot, task.previousPublishedReview);
      }
      task.earlierPublishedFeedback = earlier.snapshots;
      this.store.saveTask(task);
      return true;
    });
  }

  async readMergePublications(task: Task, pr: PullRequest) {
    const current = this.heldMergeReviewId(task)
      ? await this.readHeldPublication(task, pr)
      : undefined;
    const previous = await this.readPreviousPublication(task, current?.pr ?? pr);
    const earlier = await this.readEarlierPublications(task, previous?.pr ?? current?.pr ?? pr);
    return {
      pr: earlier.pr,
      snapshot: current?.snapshot,
      previous: previous?.snapshot,
      earlier: earlier.snapshots,
    };
  }

  private restoreDraftPublication(task: Task) {
    const intent = task.draftStart!;
    if (intent.previousPublishedReview) return intent.previousPublishedReview;
    if (task.previousPublishedReview) return task.previousPublishedReview;
    const feedback = task.feedback;
    if (
      !intent.retry ||
      feedback?.status !== 'published' ||
      !intent.ref ||
      !intent.target ||
      intent.revision.head !== feedback.revision.head
    )
      return;
    const archivePrefix = 'review.archive:' + task.id + ':';
    const archivedIds = this.store.db
      .prepare('SELECT key, value FROM settings WHERE key GLOB ?')
      .all(archivePrefix + '*')
      .filter((row) => isDeepStrictEqual(JSON.parse(String(row.value)), feedback))
      .map((row) => String(row.key).slice(archivePrefix.length));
    // A normal published review can leave historical feedback without archiving an early publication.
    if (!archivedIds.length) return;
    const rows = this.store.db
      .prepare("SELECT id, result FROM operations WHERE task_id=? AND status='done' AND id<>?")
      .all(task.id, intent.marker);
    const originals: ReviewHandle[] = [];
    for (const row of rows) {
      const handle = JSON.parse(String(row.result)) as ReviewHandle | null;
      if (
        !handle?.id ||
        !/^\d+$/.test(handle.id) ||
        handle.marker !== row.id ||
        !handle.marker.startsWith('daddyloop:' + task.id + ':') ||
        handle.authorId !== feedback.authorId ||
        !sameRevision(handle.revision, feedback.revision)
      )
        continue;
      if (archivedIds.includes(handle.id)) originals.push(handle);
    }
    if (originals.length === 1) return originals[0];
    throw new AppError(
      'unconfirmed_feedback',
      'Cannot identify the original published review. Inspect it before retrying.',
    );
  }

  private observedConflictReview(task: Task) {
    if (task.conflictFeedbackReview) return task.conflictFeedbackReview;
    const feedback = task.feedback;
    if (feedback?.status !== 'published' || feedback.revision.head !== task.revision?.head) return;
    let linkedId: string | undefined;
    try {
      const url = new URL(feedback.url);
      const prUrl = new URL(prRef(task).url);
      if (url.origin === prUrl.origin && url.pathname === prUrl.pathname)
        linkedId = /^#pullrequestreview-(\d+)$/.exec(url.hash)?.[1];
    } catch {
      // Older snapshots can lack a native review link.
    }
    const rows = this.store.db
      .prepare(
        "SELECT data FROM events WHERE task_id=? AND type IN ('review.published','review.findings_published')",
      )
      .all(task.id);
    const feedbackIds = feedback.comments.map((comment) => comment.id).sort();
    const ids = new Set<string>();
    let linkedPublication = false;
    for (const row of rows) {
      const event = JSON.parse(String(row.data)) as {
        reviewId?: string;
        snapshot?: ReviewSnapshot;
        revision?: Revision;
      };
      const id = event.reviewId;
      if (typeof id !== 'string' || !/^\d+$/.test(id)) continue;
      if (!sameRevision(event.snapshot?.revision ?? event.revision, feedback.revision)) continue;
      if (
        event.snapshot &&
        (event.snapshot.status !== 'published' || event.snapshot.authorId !== feedback.authorId)
      )
        continue;
      if (id === linkedId) linkedPublication = true;
      if (
        event.snapshot &&
        feedbackIds.length &&
        isDeepStrictEqual(event.snapshot.comments.map((comment) => comment.id).sort(), feedbackIds)
      )
        ids.add(id);
    }
    const id = linkedId
      ? linkedPublication && (!ids.size || ids.has(linkedId))
        ? linkedId
        : undefined
      : ids.size === 1
        ? [...ids][0]
        : undefined;
    if (id && feedback.authorId)
      return { id, revision: feedback.revision, authorId: feedback.authorId, marker: '' };
    if (feedback.comments.length)
      throw new AppError(
        'unconfirmed_feedback',
        'Cannot identify the original published review. Findings awaiting verification: ' +
          feedback.comments.map((comment) => comment.id).join(', '),
      );
  }

  private async recoverDraftForMerge(
    task: Task,
    pr: PullRequest,
    savedFixIncluded = false,
  ): Promise<{
    handle?: ReviewHandle;
    snapshot?: ReviewSnapshot;
    source?: ReviewHandle;
    pr: PullRequest;
  }> {
    const intent = task.draftStart!;
    this.checkDraftStartRef(task);
    if (!sameReviewTarget(intent.target ?? task.pr, pr))
      throw new AppError('draft_changed', draftInspectionRequired);
    const evidence = this.broker.outbox.writeEvidence(task.id, intent.marker);
    // The saved-fix flow also staged intents before the new PR pins existed.
    // A confirmed merge of that saved head may retire an intent with no write evidence.
    const unsent =
      evidence === 'not_started' && (savedFixIncluded || (!!intent.ref && !!intent.target));
    const source = this.restoreDraftPublication(task);
    const fromSource = async () => {
      const handle = source!;
      const archived = this.store.setting<ReviewSnapshot>(
        'review.archive:' + task.id + ':' + handle.id,
      );
      const publication = await this.readOriginalPublication(
        task,
        pr,
        handle,
        archived ?? task.feedback,
      );
      return { handle, source: handle, ...publication };
    };
    if (source && (unsent || evidence === 'refused')) return fromSource();
    if (evidence === 'refused' || unsent) {
      if (!(await this.publicationRevisionApplies(task, intent.revision, pr)))
        throw new AppError('draft_changed', draftInspectionRequired);
      const latest = await this.broker.readReviewPR(task);
      await this.retainObservedMerge(task, pr, latest);
      if (
        !sameReviewTarget(pr, latest) ||
        !sameRevision(pr, latest) ||
        latest.state !== 'merged' ||
        latest.mergeCommit !== pr.mergeCommit
      )
        throw new AppError('merge_unconfirmed', 'The merged revision changed during verification');
      return { pr: latest };
    }
    if (!intent.owner)
      throw new AppError('draft_owner_unknown', 'The original GitHub account was not recorded.');
    const candidate = { ...task };
    let handle: ReviewHandle | undefined;
    try {
      handle = await this.broker.resolveGitHubDraft(candidate, this.provider(prRef(task)));
    } catch (error) {
      if (error instanceof AppError && error.code === 'draft_dismissed') {
        task.review = candidate.review;
        task.reviewAdmission = candidate.reviewAdmission;
        task.snapshot = candidate.snapshot;
      }
      throw error;
    }
    if (!handle)
      throw new AppError(
        'draft_lookup_pending',
        'The original GitHub review has not been identified.',
      );
    if (
      handle.marker !== intent.marker ||
      handle.authorId !== intent.owner ||
      !sameRevision(handle.revision, intent.revision)
    )
      throw new AppError('draft_changed', draftInspectionRequired);
    if (source) {
      // Reconcile the successor separately. It must not hide edits or findings on either review.
      if (
        !candidate.snapshot ||
        !this.initialDraftMatches(
          { ...candidate, review: handle },
          candidate.snapshot,
          intent.owner,
        )
      ) {
        task.review = handle;
        task.reviewAdmission = handle.id;
        task.snapshot = candidate.snapshot;
        this.store.saveTask(task);
        throw new AppError('draft_changed', draftInspectionRequired);
      }
      return fromSource();
    }
    task.snapshot = candidate.snapshot;
    candidate.review = handle;
    candidate.reviewAdmission = handle.id;
    return { handle, ...(await this.readHeldPublication(candidate, pr, candidate.snapshot)) };
  }

  private assertMergeVerificationIdle(task: Task, resume = false) {
    if (canVerifyMerge(task) && !this.store.busy(task.id)) return;
    if (
      (task.state !== 'needs_input' &&
        task.state !== 'awaiting_merge' &&
        !(
          task.state === 'awaiting_publication' &&
          task.reviewFinished &&
          task.review &&
          this.broker.hasReviewObservation(task, task.review)
        ) &&
        !(
          task.state === 'awaiting_review_checks' &&
          (task.mergeVerificationRequest?.kind === 'retry' ||
            task.draftStart?.previousPublishedReview ||
            task.previousPublishedReview ||
            (task.draftStart?.retry && task.feedback?.status === 'published'))
        ) &&
        !(resume && task.state === 'paused') &&
        !(
          (resume || task.draftStart || task.mergeVerificationRequest) &&
          task.state === 'queued'
        )) ||
      this.store.busy(task.id)
    )
      throw new AppError('task_busy', 'Choose an idle task that needs attention');
  }

  private fixPendingReason(task: Task) {
    return task.fixSave
      ? `Resolve the local save for run ${task.fixSave.runId} before review.`
      : `Resume submission of saved fix ${task.pendingAuthorHead} before review.`;
  }
  private async queueMergeVerification(
    task: Task,
    pr: PullRequest,
    resume = false,
    clarification = task.mergeVerificationRequest?.clarification ?? task.draftStart?.clarification,
    request?: 'verify' | 'retry',
  ) {
    this.assertMergeVerificationIdle(task, resume);
    const intent = task.draftStart;
    const attached = this.attachedMergeReview(task);
    const archived = this.archivedReviewSource(task);
    const handle = attached ?? archived;
    if ((handle || intent?.target) && !samePullRequestTarget(task.pr, pr))
      throw new AppError('draft_changed', draftInspectionRequired);
    const savedFixIncluded = !!task.pendingFix && task.pendingAuthorHead === pr.head;
    if (
      task.fixSave ||
      pr.state !== 'merged' ||
      (pr.head !== task.revision?.head &&
        !(task.pendingFix && pr.head === task.pendingAuthorHead)) ||
      !samePullRequestTarget(task.pr, pr) ||
      ((task.ref.provider === 'github' || task.ref.provider === 'gitlab') &&
        !pr.mergeCommit &&
        !handle) ||
      (task.ref.provider === 'arcadia' && (!pr.revisionId || !this.savedFixDiffReady(task, pr))) ||
      (task.pr?.state === 'merged' && task.pr.mergeCommit && task.pr.mergeCommit !== pr.mergeCommit)
    )
      throw new AppError(
        'merge_unconfirmed',
        'The provider must confirm the merge of this task head',
      );
    pr = (await this.retireIncludedFix(task, pr)) ?? pr;
    if (task.pendingAuthorHead && task.pendingAuthorHead !== pr.head)
      throw new AppError(
        'unsubmitted_changes',
        'Inspect the saved worker changes before verifying this merge',
      );
    const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
    const currentTask = () => {
      const current = this.store.getTask(task.id);
      const currentGroup = task.groupId ? this.store.getGroup(task.groupId) : undefined;
      const valid =
        current.generation === task.generation &&
        current.state === task.state &&
        current.draftStart?.marker === intent?.marker &&
        currentGroup?.generation === group?.generation &&
        !currentGroup?.deletedAt &&
        !currentGroup?.deletion &&
        currentGroup?.daddyState !== 'paused' &&
        currentGroup?.daddyState !== 'archived';
      return { current, valid };
    };
    let recovered: Awaited<ReturnType<Engine['recoverDraftForMerge']>> | undefined;
    if (intent) {
      try {
        recovered = await this.recoverDraftForMerge(task, pr, savedFixIncluded);
      } catch (error) {
        const dismissed = error instanceof AppError && error.code === 'draft_dismissed';
        if (!dismissed && !isDraftStartRetry(error)) throw error;
        const { current, valid } = currentTask();
        if (!valid) return current;
        if (dismissed) {
          this.state(task, 'needs_input', error.message);
          return task;
        }
        intent.mergeVerification ??= { ...revisionOf(pr), mergeCommit: pr.mergeCommit };
        return this.deferDraftStart(task, error);
      }
    }
    const originalId =
      recovered?.handle?.id ?? this.heldMergeReviewId(task) ?? task.reviewAdmission ?? handle?.id;
    let retryAt: number | undefined;
    let original: { snapshot?: ReviewSnapshot; pr: PullRequest } | undefined = recovered;
    if (!original && originalId) {
      try {
        original =
          handle && originalId === handle.id
            ? await this.readOriginalPublication(
                task,
                pr,
                handle,
                archived === handle ? task.sourcePublishedFeedback : task.snapshot,
              )
            : await this.readHeldPublication(task, pr);
      } catch (error) {
        if (error instanceof AppError && error.code === 'draft_dismissed') {
          const { current, valid } = currentTask();
          if (!valid) return current;
          this.state(task, 'needs_input', error.message);
          return task;
        }
        if (!(error instanceof GitHubRetryError)) {
          if (!request || !isDraftStartRetry(error)) throw error;
          const { current, valid } = currentTask();
          return valid ? this.deferReviewRequest(task, request, error, clarification) : current;
        }
        retryAt = error.until;
      }
    }
    if (handle && !pr.mergeCommit && !original?.pr.mergeCommit)
      throw new AppError('merge_unconfirmed', 'The provider must confirm the merge commit');
    if (intent || originalId) {
      const { current, valid } = currentTask();
      if (!valid) return current;
      task.mergedReviewId = originalId;
      delete task.reviewAdmission;
      pr = original?.pr ?? pr;
    }
    this.store.transaction(() => {
      if (recovered) {
        if (
          recovered.source &&
          intent &&
          ['not_started', 'refused'].includes(
            this.broker.outbox.writeEvidence(task.id, intent.marker),
          )
        )
          task.round = Math.max(0, task.round - 1);
        if (recovered.source) task.previousPublishedReview = recovered.source;
        task.review = recovered.handle;
        delete task.draftStart;
      } else if (archived && archived.id === originalId) {
        task.review = archived;
      }
      delete task.resourcePause;
      if (!sameRevision(task.revision, pr)) {
        task.approvedAt = undefined;
        task.checksWaivedAt = undefined;
      }
      task.generation++;
      task.revision = revisionOf(pr);
      task.pr = pr;
      task.verifiedMerge = undefined;
      task.mergeVerificationActive = true;
      delete task.mergeVerificationRequest;
      delete task.publicationRetry;
      task.pendingFix = undefined;
      if (original) task.snapshot = original.snapshot;
      if (task.previousPublishedReview?.id === originalId && original?.snapshot)
        this.setFeedback(task, original.snapshot, task.previousPublishedReview);
      task.reviewerThreadId = undefined;
      if (clarification?.trim()) this.rememberClarification(task, clarification);
      this.state(task, 'reviewing', 'Checking the merged result');
      const job = this.store.enqueue(
        task,
        'reviewer',
        'verify_merge',
        'Verify the delivered PR diff and the original task outcome, including requested deployment checks. Use read-only evidence. Check prior published findings and return their verified IDs. Report incomplete if any required result cannot be verified.',
      );
      if (retryAt) this.store.saveJob({ ...job, notBefore: new Date(retryAt).toISOString() });
    });
    return task;
  }
  prAction(task: Task, pr: PullRequest, evidence: PrEvidence = {}) {
    restoreFeedbackRecheck(this.store, task);
    return nextPrAction(task, pr, {
      ...evidence,
      autoMerge: autoMergeEnabled(this.store, task),
      jobs: this.store.activeJobs(task.id),
      mergePending: !!pendingMerge(this.store, task),
    });
  }

  private acceptedConflictPublication(task: Task, pr: PullRequest) {
    const { review, conflictFeedback, reviewRecovery } = task;
    if (
      reviewRecovery?.plan &&
      conflictFeedback?.reviewId === reviewRecovery.reviewId &&
      (!review ||
        (review.id === reviewRecovery.reviewId &&
          sameRevision(review.revision, reviewRecovery.revision))) &&
      reviewRecovery.branch === pr.branch &&
      reviewRecovery.targetBranch === pr.targetBranch &&
      reviewRecovery.revision.head === pr.head &&
      matchesRecoveryPublication(conflictFeedback.snapshot, reviewRecovery)
    )
      return conflictFeedback;
  }

  // A plan switched to an ordinary fix still uses the publication it was assigned.
  private carriedFixRecovery(task: Task, pr = task.pr) {
    const recovery = task.reviewRecovery;
    if (
      !recovery ||
      !pr ||
      task.fixingMergeConflict ||
      !task.review ||
      !task.reviewFinished ||
      task.partialReview ||
      !sameOpenTarget(task.pr, pr) ||
      task.pr?.targetCloneUrl !== pr.targetCloneUrl ||
      task.revision?.head !== pr.head
    )
      return;
    if (
      this.acceptedConflictPublication(task, pr) &&
      matchesRecoveryPublication(task.snapshot, recovery)
    )
      return recovery;
  }

  workerPublicationRevision(task: Task, pr = task.pr) {
    return this.carriedFixRecovery(task, pr)?.revision ?? task.revision;
  }

  private hasPublishedFixFeedback(task: Task, pr = task.pr) {
    return (
      hasReleasedReview(task) &&
      task.snapshot?.status === 'published' &&
      sameRevision(task.snapshot.revision, task.review?.revision) &&
      sameRevision(task.snapshot.revision, this.workerPublicationRevision(task, pr))
    );
  }

  private isUnstartedConflict(task: Task, job: Job) {
    if (
      !task.revision ||
      job.role !== 'author' ||
      job.kind !== 'fix' ||
      job.initialConflictBase !== task.revision.base ||
      job.deferredResult ||
      job.timeoutRetry ||
      task.pendingFix ||
      (task.pendingAuthorHead && task.pendingAuthorHead !== task.revision.head)
    )
      return false;
    // Claiming a job can precede several read-only attempts. The original queue
    // entry survives a session pause, and preparation is recorded before Git runs.
    return !!this.store.db
      .prepare(
        `SELECT 1 FROM events queued
         WHERE queued.task_id=? AND queued.type='job.queued' AND queued.run_id=?
         AND NOT EXISTS (
           SELECT 1 FROM events started
           WHERE started.task_id=queued.task_id AND started.id>queued.id
           AND (started.type='author.conflict_preparing' OR (
             started.type='author.feedback_snapshot' AND started.run_id IN (
               SELECT id FROM jobs WHERE task_id=queued.task_id
               AND (id=queued.run_id OR json_extract(data,'$.firstAttemptId')=queued.run_id)
             )
           ))
         ) LIMIT 1`,
      )
      .get(task.id, job.firstAttemptId ?? job.id);
  }

  private waitingFix(task: Task, pr: PullRequest, job: Job, resume = false) {
    if (
      task.ref.provider !== 'github' ||
      !this.isUnstartedConflict(task, job) ||
      (!resume && (task.generation !== job.generation || task.state !== 'fixing'))
    )
      return;
    const publication = this.acceptedConflictPublication(task, pr);
    const action = this.prAction(task, pr, {
      admittingRepairId: job.id,
      resumeRepair: resume,
      unstartedConflict: true,
      retainedReviewIsAcceptedPublication: !!publication,
    });
    if (action.kind === 'repair' && action.preparation === 'preserve-checkpoint')
      return { kind: 'repair' as const, action, publication };
    if (action.kind === 'wait-mergeability') return { kind: 'wait' as const, publication };
    if (action.kind === 'fix-published' && publication && !task.conflictCheckpoint) {
      const binding = this.boundConflictReview(task, publication);
      if (binding?.complete) return { kind: 'fix' as const, publication, review: binding.review };
    }
  }

  private transferWaitingFix(
    task: Task,
    pr: PullRequest,
    job: Job,
    next: NonNullable<ReturnType<Engine['waitingFix']>>,
    resume = false,
  ) {
    const replace = resume ? undefined : job;
    const carry = !resume || task.state !== 'paused' ? job : undefined;
    if (next.kind === 'repair')
      return this.applyRepair(task, pr, next.action, {
        finishingRun: !resume,
        replace,
        publication: next.publication,
        resumeUnstarted: resume ? job : undefined,
        carry,
      });

    this.store.transaction(() => {
      if (next.kind === 'wait') {
        // Keep the previous pin until a subsequent reading can choose how to proceed.
        this.queueConflictRepair(task, job.input, {
          initialConflictBase: task.revision!.base,
          carry,
        });
        return;
      }
      if (replace) this.retireRecoveryJob(replace);
      this.invalidate(task, pr, !replace);
      task.review = next.review;
      task.reviewFinished = true;
      task.conflictFeedback = next.publication;
      task.feedback = task.snapshot = next.publication.snapshot;
      this.state(task, 'fixing', 'The worker is applying the revised architecture plan.');
      const queued = this.store.enqueue(task, 'author', 'fix', job.input);
      queued.initialConflictBase = pr.base;
      if (carry) queued.instructions = carry.instructions;
      this.store.saveJob(queued);
    });
    return true;
  }

  async refreshWaitingConflict(job: Job, pr: PullRequest) {
    const task = this.store.getTask(job.taskId);
    const next = this.waitingFix(task, pr, job);
    if (!next) return false;
    if (next.kind === 'wait') return 'wait';
    if (!sameRevision(task.revision, pr) && !(await this.targetAdvancedForFix(task, pr)))
      return false;
    return this.lock(job.taskId, async () => {
      const current = this.store.getTask(job.taskId);
      const admission = this.waitingFix(current, pr, job);
      if (!admission || !sameRevision(current.revision, task.revision)) return false;
      return this.transferWaitingFix(current, pr, job, admission);
    });
  }

  private interruptedFixJob(task: Task) {
    if (
      task.inputRequest ||
      task.resumeState !== 'fixing' ||
      (task.state !== 'paused' && task.state !== 'needs_input') ||
      this.store.busy(task.id)
    )
      return;
    const job = this.store
      .jobs(task.id)
      .findLast(
        (candidate) =>
          candidate.kind === 'fix' &&
          candidate.role === 'author' &&
          candidate.generation === task.generation - 1,
      );
    if (!job) return;
    if (task.state === 'paused') return job.status === 'cancelled' ? job : undefined;
    if (job.status === 'failed' && job.errorCode === 'server_restarted') return job;
    if (job.status !== 'cancelled') return;
    // The resource monitor trusts the pause saved with this generation, even if
    // the service stopped before appending the audit event.
    if (this.matchesResourcePause(task)) return job;
    if (
      this.store.db
        .prepare(
          `SELECT 1 FROM events WHERE task_id=? AND type='service.interrupted'
       AND (run_id=? OR run_id IS NULL) AND json_extract(data,'$.reason')=? AND id>(
         SELECT max(id) FROM events WHERE task_id=? AND type='job.queued'
         AND run_id=?
       ) LIMIT 1`,
        )
        .get(task.id, job.id, task.reason ?? '', task.id, job.firstAttemptId ?? job.id)
    )
      return job;
  }

  private admittedCarriedFix(task: Task, job: Job) {
    if (!this.carriedFixRecovery(task)) return false;
    // A replacement for an admitted ordinary fix has no merge target to prepare.
    if (!job.initialConflictBase) return true;
    const origin = job.firstAttemptId ?? job.id;
    return !!this.store.db
      .prepare(
        `SELECT 1 FROM events WHERE task_id=? AND type='author.feedback_snapshot'
         AND run_id IN (SELECT id FROM jobs WHERE task_id=?
           AND (id=? OR json_extract(data,'$.firstAttemptId')=?)) LIMIT 1`,
      )
      .get(task.id, task.id, origin, origin);
  }

  private hasPendingFixOperations(task: Task, review: ReviewHandle) {
    const pending = this.store.db
      .prepare("SELECT id,request FROM operations WHERE task_id=? AND status='pending'")
      .all(task.id);
    if (!pending.length) return false;
    // Publication seals a draft but does not settle the outcome of each earlier
    // write. Keep those receipts pending without blocking work on another review.
    const closedDrafts = this.store.db.prepare(
      `SELECT creation.result FROM operations creation
       JOIN events published ON published.task_id=creation.task_id
         AND published.type IN ('review.published','review.findings_published')
         AND json_extract(published.data,'$.reviewId')=json_extract(creation.result,'$.id')
       WHERE creation.task_id=$task AND creation.status='done'
         AND json_extract(creation.result,'$.marker')=creation.id
         AND json_extract(creation.result,'$.id')<>$review AND creation.id<>$marker
         AND substr($id,1,length(creation.id)+1)=creation.id || ':'
         AND published.id>(
           SELECT MAX(id) FROM events
           WHERE task_id=$task AND type='operation.started'
             AND json_extract(data,'$.operationId')=$id
         )
         AND json_extract(creation.result,'$.revision.head')=CASE
           WHEN json_extract(published.data,'$.snapshot.status')='published'
             THEN json_extract(published.data,'$.snapshot.revision.head')
           -- Older findings publication events recorded the native ID and revision.
           -- They establish closure without attesting to the comments or coverage.
           WHEN published.type='review.findings_published'
             AND json_type(published.data,'$.snapshot') IS NULL
             THEN json_extract(published.data,'$.revision.head')
         END
       `,
    );
    return pending.some(({ id, request }) => {
      const key = String(id);
      if (this.broker.outbox.isActive(key)) return true;
      return !closedDrafts
        .all({ id: key, task: task.id, review: review.id, marker: review.marker })
        .some(({ result }) => isReviewWrite(JSON.parse(String(result)), key, String(request)));
    });
  }

  // Both polling and an explicit resume keep the ordinary checkout and its
  // publication. The worker rechecks the native review before running the model.
  private async resumeCarriedFix(
    task: Task,
    job: Job,
    manual?: { reason: string; check?: () => void },
  ) {
    if (
      job.deferredResult ||
      task.conflictCheckpoint ||
      task.pendingFix ||
      (task.pendingAuthorHead && task.pendingAuthorHead !== task.revision?.head)
    )
      return false;
    const groupGeneration = task.groupId ? this.store.getGroup(task.groupId).generation : undefined;
    const ref = prRef(task);
    const pr = await this.broker.readReviewPR(task, this.provider(ref));
    manual?.check?.();
    if (
      !this.carriedFixRecovery(task, pr) ||
      pr.draft !== false ||
      (!sameRevision(task.revision, pr) && !(await this.fixCanContinueOnAdvancedBase(task, pr)))
    )
      return false;
    manual?.check?.();
    const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
    if (
      (group &&
        (group.generation !== groupGeneration ||
          (!manual && group.generation !== job.groupGeneration) ||
          group.deletedAt ||
          group.deletion ||
          group.daddyState === 'paused' ||
          group.daddyState === 'archived')) ||
      this.hasPendingFixOperations(task, task.review!)
    )
      return false;
    const keepInstructions = task.state !== 'paused';
    this.store.transaction(() => {
      this.state(
        task,
        'fixing',
        'Continuing the interrupted fix against confirmed published feedback.',
      );
      const resumed = this.store.enqueue(task, 'author', 'fix', job.input);
      if (keepInstructions) {
        resumed.instructions = job.instructions;
        this.store.saveJob(resumed);
      }
      if (manual) this.store.event(task.id, 'human.resume', { reason: manual.reason });
    });
    return true;
  }

  // Called under the task lock, after the router has selected the required preparation.
  async applyRepair(
    task: Task,
    pr: PullRequest,
    action: Extract<PrAction, { kind: 'repair' }>,
    options: {
      snapshot?: ReviewSnapshot;
      checkpoint?: (task: Task) => Promise<string>;
      finishingRun?: boolean;
      clarification?: string;
      replace?: Job;
      publication?: NonNullable<Task['conflictFeedback']>;
      resumeUnstarted?: Job;
      carry?: Job;
      fixChecks?: ConflictChecks;
    } = {},
  ) {
    if (
      action.preparation === 'preserve-checkpoint' &&
      task.revision?.base !== pr.base &&
      !options.replace &&
      !options.resumeUnstarted &&
      !(await this.targetAdvancedForFix(task, pr))
    ) {
      if (!(await this.refreshConflictFeedback(task, pr, targetDivergenceRecheckReason)))
        this.recheckChangedFeedback(task, pr, undefined, targetDivergenceRecheckReason);
      return true;
    }
    if (action.preparation === 'retire-draft') {
      if (
        !task.review?.authorId ||
        options.snapshot?.authorId !== task.review.authorId ||
        this.store.pendingReviewWrites(task.id, task.review.marker).length
      )
        return false;
      if (!(await this.retireSupersededDraft(task, this.provider(prRef(task))))) return true;
    }
    let checkpoint =
      action.preparation === 'preserve-checkpoint'
        ? task.conflictCheckpoint
        : task.obsoleteConflict?.revision.head === pr.head
          ? task.obsoleteConflict.checkpoint
          : undefined;
    if (action.preparation === 'checkpoint') {
      if (!options.checkpoint)
        throw new Error('Conflict repair requires a checkpoint of the author changes');
      checkpoint = await options.checkpoint(task);
    }
    const feedback =
      options.publication?.snapshot ?? options.snapshot ?? task.snapshot ?? task.feedback;
    const feedbackReview = task.review ?? task.conflictFeedbackReview;
    const applicableFeedback =
      feedback?.status === 'published' &&
      feedback.revision.head === pr.head &&
      sameRevision(feedback.revision, feedbackReview?.revision) &&
      sameOpenTarget(task.pr, pr) &&
      task.pr?.targetCloneUrl === pr.targetCloneUrl;
    const conflictFeedback =
      options.publication ??
      (applicableFeedback &&
      feedbackReview &&
      (feedback.comments.length || this.broker.hasReviewObservation(task, feedbackReview))
        ? { reviewId: feedbackReview.id, snapshot: feedback, marker: feedbackReview.marker }
        : action.preparation === 'preserve-checkpoint'
          ? task.conflictFeedback === undefined
            ? legacyConflictFeedback(this.store, task)
            : task.conflictFeedback
          : undefined);
    this.store.transaction(() => {
      if (options.clarification?.trim()) this.rememberClarification(task, options.clarification);
      if (options.replace) {
        this.retireRecoveryJob(options.replace);
        delete task.feedbackRecheck;
        delete task.feedbackRecheckReview;
      }
      if (action.preparation !== 'resume') {
        if (action.preparation === 'checkpoint') delete task.fixSave;
        if (action.preparation === 'preserve-checkpoint') this.recordObsoleteConflict(task, pr);
        if (!options.replace || !sameRevision(task.revision, pr)) {
          this.invalidate(task, pr, !options.finishingRun);
        } else {
          task.pr = pr;
        }
        task.pendingFix = undefined;
        task.conflictCheckpoint = checkpoint;
        task.conflictFeedback =
          conflictFeedback?.snapshot.revision.head === pr.head ? conflictFeedback : null;
        if (applicableFeedback) {
          task.feedback = feedback;
          task.conflictFeedbackReview = feedbackReview;
        }
      }
      // Resuming can allocate a new job after the merge already began.
      const initialConflictBase =
        options.resumeUnstarted ||
        (action.preparation !== 'resume' &&
          (action.preparation !== 'preserve-checkpoint' || options.finishingRun))
          ? pr.base
          : undefined;
      const queued = this.queueConflictRepair(
        task,
        (options.replace ?? options.resumeUnstarted)?.input,
        {
          replace: options.replace,
          initialConflictBase,
          carry: options.carry,
        },
      );
      if (options.fixChecks) {
        const { runId, summary, actionId } = options.fixChecks;
        queued.fixChecks = { runId, summary, revision: revisionOf(pr) };
        queued.actionId = actionId;
        this.store.saveJob(queued);
      }
      if (action.preparation === 'checkpoint')
        this.store.event(task.id, 'author.conflict_checkpoint', {
          head: checkpoint,
          revision: task.revision,
        });
    });
    return true;
  }

  private queueConflictRepair(
    task: Task,
    instruction = 'Resolve the merge conflicts in the prepared working copy. Preserve the intended behavior of both branches and verify the result.',
    {
      replace,
      initialConflictBase,
      carry = replace,
    }: { replace?: Job; initialConflictBase?: string; carry?: Job } = {},
  ) {
    task.fixingMergeConflict = true;
    this.state(task, 'fixing', 'Worker assigned to resolve the GitHub merge conflict');
    const queued = this.store.enqueue(task, 'author', 'fix', instruction);
    if (carry) queued.instructions = carry.instructions;
    if (initialConflictBase) queued.initialConflictBase = initialConflictBase;
    if (initialConflictBase || carry) this.store.saveJob(queued);
    return queued;
  }

  private matchesStoppedConflict(task: Task, runId: string) {
    if (
      task.state !== 'needs_input' ||
      task.resumeState !== 'fixing' ||
      !task.fixingMergeConflict ||
      task.inputRequest ||
      task.pendingFix ||
      !task.revision ||
      task.ref.provider !== 'github' ||
      isTicket(task)
    )
      return false;
    const last = this.store.jobs(task.id).at(-1);
    if (
      last?.id !== runId ||
      last.kind !== 'fix' ||
      last.role !== 'author' ||
      last.status !== 'completed' ||
      last.generation !== task.generation
    )
      return false;
    const result = this.store.recordedAgentResult(task.id, runId);
    return (
      result?.status === 'incomplete' &&
      result.checkedHead === task.revision.head &&
      !result.question
    );
  }

  private async handOffIncompleteFix(
    task: Task,
    result: AgentResult,
    pr: PullRequest,
    job: Job,
    checkpoint: (task: Task, save?: FixSave) => Promise<string>,
    feedback?: ReviewSnapshot | null,
  ) {
    const action = this.prAction(task, pr, { report: { kind: 'fix', result } });
    if (action.kind !== 'repair' || action.preparation !== 'checkpoint') return false;
    if (feedback && !(await this.matchesPublishedFixFeedback(task, feedback)))
      throw new AppError(
        'stale_revision',
        'The published review changed before saving the checkpoint.',
      );
    return this.applyRepair(task, pr, action, {
      checkpoint: (current) => this.writeFixSave(current, job, result.summary, checkpoint, pr),
      snapshot: feedback ?? task.feedback,
      finishingRun: true,
    });
  }

  // The caller holds the task lock. Consume only an already-confirmed receipt
  // whose commit is included in the live PR; keep the worktree and review intact.
  async retireIncludedFix(task: Task, pr: PullRequest) {
    const saved = task.pendingAuthorHead;
    const merged = pr.state === 'merged' && !!pr.mergeCommit;
    if (
      !saved ||
      saved === pr.head ||
      task.fixSave ||
      task.pendingFix ||
      task.state === 'awaiting_push' ||
      task.state === 'paused' ||
      task.ref.provider !== 'github' ||
      isTicket(task) ||
      !task.revision ||
      (task.revision.head !== saved && task.revision.head !== pr.head) ||
      !(merged ? samePullRequestTarget(task.pr, pr) : sameOpenTarget(task.pr, pr))
    )
      return;
    const receipt = this.store.db
      .prepare(
        `SELECT e.id,e.data,j.status,json_extract(j.data,'$.kind') kind,json_extract(j.data,'$.role') role FROM events e LEFT JOIN jobs j
      ON j.id=e.run_id AND j.task_id=e.task_id WHERE e.task_id=? AND e.type='author.fixes_saved'
      ORDER BY e.id DESC LIMIT 1`,
      )
      .get(task.id);
    if (
      !receipt ||
      receipt.status !== 'completed' ||
      receipt.kind !== 'fix' ||
      receipt.role !== 'author'
    )
      return;
    const original = JSON.parse(String(receipt.data));
    if (
      !original.revision?.head ||
      original.revision.head === saved ||
      original.head !== saved ||
      original.branch !== pr.branch ||
      original.targetBranch !== pr.targetBranch
    )
      return;
    const confirmed = this.store.db
      .prepare(
        `SELECT 1 FROM events sent
      JOIN events observed ON observed.task_id=sent.task_id AND observed.id>sent.id
      WHERE sent.task_id=? AND sent.id>? AND sent.type='author.submitted'
        AND json_extract(sent.data,'$.head')=? AND json_extract(sent.data,'$.pushed')=1
        AND observed.type='revision.changed' AND json_extract(observed.data,'$.revision.head')=? LIMIT 1`,
      )
      .get(task.id, receipt.id, saved, saved);
    if (!confirmed) return;
    const ref = prRef(task),
      provider = this.provider(ref);
    if ((await provider.targetAdvanced?.(ref, saved, pr.head)) !== true) return;
    const fresh = await this.broker.readReviewPR(task, provider);
    if (task.reviewAdmission && !samePullRequestTarget(pr, fresh))
      throw new AppError('draft_changed', draftInspectionRequired);
    if (
      merged
        ? !sameMergedRevision(pr, fresh)
        : !sameOpenTarget(pr, fresh) || !sameRevision(pr, fresh)
    )
      return;
    this.store.transaction(() => {
      delete task.pendingAuthorHead;
      this.store.saveTask(task);
      this.store.event(task.id, 'author.confirmed_fix_included', {
        saved,
        head: pr.head,
        receipt: Number(receipt.id),
      });
    });
    return fresh;
  }
  private async targetAdvancedForFix(task: Task, pr: PullRequest, allowDraft = false) {
    const pinned = task.revision;
    return (
      task.ref.provider === 'github' &&
      !!pinned &&
      !task.pendingFix &&
      (!task.pendingAuthorHead || task.pendingAuthorHead === pinned.head) &&
      (pr.draft === false || (allowDraft && pr.draft === true)) &&
      pr.head === pinned.head &&
      pr.base !== pinned.base &&
      sameOpenTarget(task.pr, pr) &&
      (await this.provider(prRef(task)).targetAdvanced?.(prRef(task), pinned.base, pr.base)) ===
        true
    );
  }

  async fixCanContinueOnAdvancedBase(task: Task, pr: PullRequest, resumeConflict = false) {
    const pinned = task.revision;
    if (!pinned) return false;
    if (task.fixingMergeConflict) {
      if (!resumeConflict || !autoMergeEnabled(this.store, task) || !task.authorWorktree)
        return false;
    } else if (
      !sameRevision(task.ciRepairRevision, pinned) &&
      !this.hasPublishedFixFeedback(task, pr)
    )
      return false;
    return this.targetAdvancedForFix(task, pr, !task.fixingMergeConflict);
  }

  private recordedAgentResult(taskId: string, runId: string): AgentResult | undefined {
    const result = this.store.db
      .prepare(
        "SELECT json_extract(data,'$.text') AS text FROM events WHERE task_id=? AND run_id=? AND type='runtime.item' AND json_extract(data,'$.type')='agentMessage' AND json_extract(data,'$.phase')='final_answer' ORDER BY id DESC LIMIT 1",
      )
      .get(taskId, runId);
    if (typeof result?.text !== 'string') return;
    try {
      const value = JSON.parse(result.text);
      if (
        value &&
        typeof value.summary === 'string' &&
        typeof value.checkedHead === 'string' &&
        (value.question == null || typeof value.question === 'string')
      )
        return value;
    } catch {
      /* Earlier agents could leave plain text instead of a structured result. */
    }
  }

  private questionEventRun(inputRunId: unknown, runId: unknown) {
    if (typeof inputRunId === 'string' && (runId == null || runId === inputRunId))
      return inputRunId;
    if (inputRunId == null && typeof runId === 'string') return runId;
  }

  private restoreProfileQuestion(task: Task) {
    const request = task.inputRequest;
    if (
      !request ||
      request.generation >= task.generation ||
      !task.feedbackRecheck ||
      !task.reviewAfterChecks ||
      !task.revision ||
      (task.state !== 'needs_input' &&
        !(task.state === 'paused' && request.pausedQuestion !== undefined))
    )
      return;
    const history = this.store.db
      .prepare(
        `SELECT type,run_id,data FROM events WHERE task_id=?
        AND type IN ('task.state','job.interrupted','agents.updated','job.queued',
          'revision.changed','ticket.pr_connected') ORDER BY id DESC`,
      )
      .iterate(task.id);
    let generation = task.generation;
    for (const event of history) {
      const { type } = event;
      const data = JSON.parse(String(event.data));
      if (profileGenerationContinues(type, data, generation - 1)) {
        generation--;
        continue;
      }
      const sameRequest =
        data.generation === generation &&
        ((type === 'task.state' &&
          data.head === task.revision.head &&
          this.questionEventRun(data.inputRunId, event.run_id) === request.runId &&
          (data.state === 'needs_input' || data.state === 'paused')) ||
          (type === 'job.interrupted' && data.preservedRequest === request.runId));
      if (sameRequest && generation === request.generation) {
        request.generation = task.generation;
        this.store.saveTask(task);
        return;
      }
      if (sameRequest && type === 'task.state' && data.previousState === 'paused') continue;
      if (type !== 'job.queued' || data.replaces) return;
    }
  }

  private restoreInterruptedQuestion(task: Task) {
    if (
      task.inputRequest ||
      task.state !== 'needs_input' ||
      task.reason !== interruptedByRestart ||
      !task.feedbackRecheck ||
      !task.reviewAfterChecks ||
      !task.revision
    )
      return;
    const history = this.store.db
      .prepare(
        `SELECT id,type,run_id,data FROM events WHERE task_id=?
        AND type IN ('task.state','job.interrupted','job.queued','agents.updated',
          'review.question_restored','revision.changed','ticket.pr_connected') ORDER BY id DESC`,
      )
      .all(task.id);
    const jobs = new Map(this.store.jobs(task.id).map((job) => [job.id, job]));
    const head = task.revision.head;
    let generation = task.generation;
    let preservedRun: string | undefined;
    let interruptedRun: string | undefined;
    let restartState = false;
    let restoredState = false;
    let resume: { eventId: number; runId?: string } | undefined;
    let resumedQuestion: string | undefined;
    const restartQueues: number[] = [];
    for (const event of history) {
      const data = JSON.parse(String(event.data));
      const job = typeof event.run_id === 'string' ? jobs.get(event.run_id) : undefined;
      if (restoredState && event.type !== 'task.state') return;
      if (event.type === 'review.question_restored') {
        if (
          interruptedRun ||
          restartState ||
          data.generation !== generation ||
          data.target !== reviewTarget(task) ||
          job?.status !== 'completed' ||
          (preservedRun !== undefined && preservedRun !== job.id)
        )
          return;
        preservedRun = job.id;
        restoredState = true;
        continue;
      }
      if (event.type === 'job.interrupted') {
        if (interruptedRun || restartState || !job) return;
        interruptedRun = job.id;
        if (data.preservedRequest !== undefined) {
          if (
            typeof data.preservedRequest !== 'string' ||
            (preservedRun !== undefined && preservedRun !== data.preservedRequest) ||
            data.previousGeneration !== generation - 1 ||
            data.generation !== generation
          )
            return;
          preservedRun = data.preservedRequest;
        }
        continue;
      }

      if (event.type === 'job.queued' && !data.replaces) {
        // A chat without a state transition does not replace the request.
        // A cancelled queue entry can be newer than the running chat it followed.
        if (
          job?.kind === 'chat' &&
          job.id !== interruptedRun &&
          ((job.status === 'completed' &&
            !restartState &&
            !interruptedRun &&
            job.generation === generation) ||
            (job.status === 'cancelled' &&
              !job.startedAt &&
              (job.generation === generation || job.generation === generation - 1)))
        )
          continue;
        if (
          job?.kind !== 'chat' ||
          job.status !== 'failed' ||
          job.errorCode !== 'server_restarted' ||
          job.error !== interruptedByRestart ||
          (interruptedRun !== undefined && interruptedRun !== job.id)
        )
          return;
        // The released recovery handler can stop after saving the failed job,
        // before writing the task, state event or interruption event.
        if (job.generation === generation && !interruptedRun && !restartState) continue;
        if (job.generation !== generation - 1) return;
        generation--;
        restartQueues.push(Number(event.id));
        interruptedRun = undefined;
        restartState = false;
        continue;
      }

      if (event.type === 'task.state') {
        if (data.generation !== generation) return;
        const namedRun = this.questionEventRun(data.inputRunId, event.run_id);
        if (resume) {
          if (data.state !== 'paused') return;
          const samePause = resume.runId
            ? data.previousState === 'needs_input' &&
              data.head === head &&
              namedRun === resume.runId
            : data.reason === 'Paused with the session' &&
              !!task.groupId &&
              sessionPauseRestored(
                this.store,
                task.groupId,
                Number(event.id),
                resume.eventId,
                Number.MAX_SAFE_INTEGER,
              );
          if (!samePause) return;
          resume = undefined;
          generation--;
          continue;
        }
        if (data.state !== 'needs_input') return;
        const taskResume = data.previousState === 'paused' && data.head === head && !!namedRun;
        const sessionResume =
          data.previousState === undefined &&
          data.head === undefined &&
          data.inputRunId === undefined &&
          event.run_id == null &&
          !!task.groupId;
        if (!restoredState && !interruptedRun && !restartState && (taskResume || sessionResume)) {
          if (
            typeof data.reason !== 'string' ||
            (resumedQuestion !== undefined && resumedQuestion !== data.reason) ||
            (taskResume && preservedRun !== undefined && preservedRun !== namedRun)
          )
            return;
          resumedQuestion = data.reason;
          if (taskResume) preservedRun = namedRun;
          resume = { eventId: Number(event.id), runId: taskResume ? namedRun : undefined };
          continue;
        }
        if (data.head !== head) return;
        if (restoredState) {
          if (job?.id !== preservedRun || data.inputRunId !== preservedRun) return;
          restoredState = false;
          continue;
        }
        if (data.reason === interruptedByRestart) {
          if (restartState || data.previousState !== 'needs_input') return;
          restartState = true;
          continue;
        }
        if (
          interruptedRun ||
          restartState ||
          !restartQueues.length ||
          (resumedQuestion !== undefined && resumedQuestion !== data.reason) ||
          typeof data.reason !== 'string'
        )
          return;
        if (!namedRun && (data.inputRunId != null || event.run_id != null)) return;
        const acceptedRun = namedRun;
        const runId =
          acceptedRun ??
          this.store.db
            .prepare(
              `SELECT run_id FROM events WHERE task_id=? AND id<?
              AND type='runtime.item' AND json_extract(data,'$.type')='agentMessage'
              AND json_extract(data,'$.phase')='final_answer' ORDER BY id DESC LIMIT 1`,
            )
            .get(task.id, event.id)?.run_id;
        const owner = typeof runId === 'string' ? jobs.get(runId) : undefined;
        if (
          owner?.status !== 'completed' ||
          owner.generation !== generation ||
          (preservedRun !== undefined && preservedRun !== owner.id)
        )
          return;
        // Both task.state formats bind the accepted text to the completed run.
        // Only older unnamed transitions need the redacted transcript.
        if (acceptedRun == null) {
          const result = this.recordedAgentResult(task.id, owner.id);
          const recorded = result && (result.question || result.summary);
          if (
            !result ||
            !requestsHumanInput(result) ||
            result.checkedHead !== head ||
            (recorded !== data.reason &&
              recorded !== redact(data.reason) &&
              JSON.stringify(recorded) !== redact(JSON.stringify(data.reason)))
          )
            return;
        }
        this.store.transaction(() => {
          this.state(
            task,
            'needs_input',
            data.reason,
            owner,
            data.reviewDispute === 'daddy' ? 'daddy' : undefined,
          );
          this.store.event(
            task.id,
            'review.question_restored',
            {
              restartQueues,
              generation: task.generation,
              target: reviewTarget(task),
            },
            owner.id,
          );
        });
        return;
      }

      if (interruptedRun || restartState) return;
      if (profileGenerationContinues(event.type, data, generation - 1)) {
        generation--;
        continue;
      }
      if (event.type !== 'agents.updated' || data.role !== 'reviewer' || !data.groupId) return;
    }
  }

  async recoverInterruptedFix(
    id: string,
    checkpoint: (task: Task, save?: FixSave) => Promise<string>,
  ) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id);
      if (
        task.state !== 'needs_input' ||
        !(task.resumeState === 'fixing' || task.resumeState === 'needs_input') ||
        task.fixSave ||
        task.pendingFix ||
        task.fixingMergeConflict ||
        this.store.busy(id)
      )
        return;
      const job = this.store.jobs(id).at(-1);
      if (task.resumeState === 'needs_input') {
        if (
          job?.kind !== 'chat' ||
          job.role !== 'author' ||
          job.status !== 'failed' ||
          job.errorCode !== 'stale_revision' ||
          job.generation !== task.generation ||
          job.error !== task.reason ||
          !job.actionId?.startsWith('daddy:') ||
          !task.review ||
          !hasReleasedReview(task) ||
          task.snapshot?.status !== 'published'
        )
          return;
        const previous = this.store.jobs(id).at(-2);
        if (
          previous?.kind !== 'fix' ||
          previous.status !== 'completed' ||
          previous.generation !== task.generation
        )
          return;
        const result = this.recordedInputReply(task, previous)?.result;
        if (
          !result ||
          !requestsHumanInput(result) ||
          !result.question?.trim() ||
          result.checkedHead !== task.revision?.head
        )
          return;
        const group = task.groupId && this.store.getGroup(task.groupId);
        if (
          !group ||
          group.generation !== job.groupGeneration ||
          group.deletion ||
          group.deletedAt ||
          group.daddyState === 'paused' ||
          group.daddyState === 'archived'
        )
          return;
        const pr = await this.broker.readReviewPR(task);
        if (
          !sameOpenTarget(task.pr, pr) ||
          (!sameRevision(pr, task.revision) && !(await this.fixCanContinueOnAdvancedBase(task, pr)))
        )
          return;
        this.store.transaction(() => this.queueAnsweredFix(task, job.input, job.actionId));
        return;
      }
      if (!job || job.kind !== 'fix') return;
      const restarted = restartInterrupted(task, job);
      if (!restarted && job.generation !== task.generation) return;
      const interrupted = restarted ? this.interruptedFixJob(task) : undefined;
      if (interrupted?.id === job.id && this.admittedCarriedFix(task, interrupted)) {
        await this.resumeCarriedFix(task, interrupted);
        return;
      }
      const staleStart =
        job.status === 'failed' &&
        job.errorCode === 'stale_revision' &&
        job.error === task.reason &&
        job.error ===
          'AppError: The PR changed before the queued job started. Reconcile and review the new revision.';
      if (staleStart || restarted) {
        if (
          task.ref.provider !== 'github' ||
          !hasReleasedReview(task) ||
          !task.review ||
          task.snapshot?.status !== 'published' ||
          !sameRevision(task.review.revision, task.revision) ||
          task.fixSave
        )
          return;
        const ref = prRef(task),
          provider = this.provider(ref);
        const pr = await this.broker.readReviewPR(task, provider);
        await this.retireIncludedFix(task, pr);
        if (task.pendingAuthorHead && task.pendingAuthorHead !== task.revision?.head) return;
        const same =
          sameRevision(pr, task.revision) && sameOpenTarget(task.pr, pr) && pr.draft === false;
        if (!(restarted && same) && !(await this.fixCanContinueOnAdvancedBase(task, pr))) return;
        if (restarted) {
          const native = await this.broker.readObservedReview(
            task,
            task.review,
            task.snapshot,
            provider,
          );
          const pending = this.store.db
            .prepare("SELECT 1 FROM operations WHERE task_id=? AND status='pending'")
            .get(task.id);
          if (pending || native.status !== 'published' || native.revision.head !== pr.head) return;
          this.setFeedback(task, native);
        }
        const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
        if (
          group &&
          (group.generation !== job.groupGeneration ||
            group.deletedAt ||
            group.deletion ||
            group.daddyState === 'paused' ||
            group.daddyState === 'archived')
        )
          return;
        this.store.transaction(() => {
          this.state(
            task,
            'fixing',
            restarted
              ? 'Continuing the interrupted fix against confirmed published feedback.'
              : 'The target branch advanced. Continuing the published feedback on the same PR commit.',
          );
          this.store.enqueue(task, 'author', 'fix', job.input);
        });
        return;
      }
      if (job.status !== 'completed' || !autoMergeEnabled(this.store, task)) return;
      const reply = this.recordedInputReply(task, job);
      const result = reply?.result;
      if (
        !reply ||
        result?.status !== 'incomplete' ||
        !matchesRecordedReplyText(task.reason, result.summary, reply.structured) ||
        result.question ||
        result.checkedHead !== task.revision?.head
      )
        return;
      const feedback = this.releasedFixFeedback(job);
      try {
        await this.handOffIncompleteFix(
          task,
          result,
          await this.broker.readReviewPR(task),
          job,
          checkpoint,
          feedback,
        );
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== 'stale_revision') throw error;
        this.state(task, 'needs_input', error.message);
      }
    });
  }

  private archivePublishedReview(task: Task, handle: ReviewHandle, snapshot: ReviewSnapshot) {
    this.store.setSetting('review.archive:' + task.id + ':' + handle.id, snapshot);
    this.rememberPublishedSource(task, handle);
    task.sourcePublishedFeedback = snapshot;
    this.setFeedback(task, snapshot, handle);
  }

  private handOffPublishedReview(
    task: Task,
    pr: PullRequest,
    handle: ReviewHandle,
    snapshot: ReviewSnapshot,
    clarification?: string,
    retry = false,
  ) {
    this.store.transaction(() => {
      this.archivePublishedReview(task, handle, snapshot);
      if (clarification?.trim()) this.rememberClarification(task, clarification);
      this.invalidate(task, pr);
      if (retry)
        task.mergeVerificationRequest = {
          kind: 'retry',
          sourceReviewId: handle.id,
          clarification,
          retryAt: 0,
          delay: 7500,
        };
      this.state(task, 'queued', 'Preparing the next review with the published findings');
    });
  }

  private async movePublishedReview(task: Task, pr: PullRequest, clarification?: string) {
    const handle = task.review;
    if (
      !handle ||
      task.snapshot?.status !== 'published' ||
      handle.revision.head !== pr.head ||
      !this.broker.hasReviewObservation(task, handle)
    )
      return false;
    if (!(await this.publicationRevisionApplies(task, handle.revision, pr))) {
      this.state(task, 'needs_input', draftInspectionRequired);
      return true;
    }
    const groupGeneration = task.groupId && this.store.getGroup(task.groupId).generation;
    const publication = await this.readOriginalPublication(task, pr, handle, task.snapshot);
    const latest = this.store.getTask(task.id);
    if (
      latest.generation !== task.generation ||
      !this.currentReviewStart(latest) ||
      (task.groupId && this.store.getGroup(task.groupId).generation !== groupGeneration)
    )
      return true;
    this.handOffPublishedReview(task, publication.pr, handle, publication.snapshot, clarification);
    return true;
  }

  private async changeReviewRevision(task: Task, pr: PullRequest, clarification?: string) {
    if (await this.movePublishedReview(task, pr, clarification)) return;
    if (task.state === 'needs_input' && task.resumeState === 'reviewing') {
      if (await this.resumeReviewAfterResourcePause(task, pr, clarification)) return;
      if (this.store.getTask(task.id).generation !== task.generation) return;
    }
    const handle = task.review;
    if (
      task.ref.provider === 'github' &&
      handle &&
      !task.pendingFix &&
      ['reviewing', 'awaiting_review_checks', 'awaiting_publication'].includes(task.state) &&
      sameOpenTarget(task.pr, pr) &&
      pr.draft === false &&
      sameRevision(handle.revision, task.revision) &&
      handle.revision.head === pr.head &&
      handle.revision.base !== pr.base
    ) {
      const groupGeneration = task.groupId && this.store.getGroup(task.groupId).generation;
      const draft = await this.broker.readObservedReview(
        task,
        handle,
        undefined,
        this.provider(prRef(task)),
      );
      const reusable =
        draft.status === 'draft' &&
        draft.revision.head === pr.head &&
        !(await this.draftCarryProblem(task, pr, draft));
      const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
      if (
        this.store.getTask(task.id).generation !== task.generation ||
        (group &&
          (group.generation !== groupGeneration ||
            group.deletedAt ||
            group.deletion ||
            group.daddyState === 'paused' ||
            group.daddyState === 'archived'))
      )
        return;
      if (reusable) {
        this.store.transaction(() =>
          this.restartNativeReview(
            task,
            pr,
            draft,
            'The target branch advanced. Reviewing the updated change.',
          ),
        );
        return;
      }
    }
    const hadUnpublished =
      task.review && task.snapshot?.status !== 'published' && task.state !== 'awaiting_push';
    const previous = task.snapshot;
    this.invalidate(task, pr);
    if (hadUnpublished) {
      if (handle) task.resumeState = 'reviewing';
      task.review = handle;
      task.snapshot = previous;
    }
    this.state(
      task,
      hadUnpublished ? 'needs_input' : 'queued',
      hadUnpublished ? staleNativeDraft : 'New revision is ready for review',
    );
  }
  // The caller holds the task lock. Re-read PR metadata after the review evidence.
  async recheckReviewedMerge(
    task: Task,
    observed: PullRequest,
  ): Promise<
    { pr: PullRequest; reason?: string; checkpoint: number } | { pr?: undefined; reason: string }
  > {
    if (
      observed.state !== 'merged' ||
      !observed.mergeCommit ||
      task.revision?.head !== observed.head ||
      !samePullRequestTarget(task.pr, observed) ||
      (task.pr?.state === 'merged' && task.pr.mergeCommit !== observed.mergeCommit)
    )
      return { reason: 'GitHub has not confirmed a merge of the reviewed revision and target' };
    for (let attempt = 0; attempt < 2; attempt++) {
      const checkpoint = this.broker.findingCheckpoint(task.id);
      const reason = sameRevision(task.revision, observed)
        ? await this.reviewedMergeBlocker(task, observed)
        : 'The merged comparison base changed. Verify the merged result.';
      const pr = await this.broker.readReviewPR(task, this.provider(prRef(task)));
      if (!sameMergedRevision(observed, pr))
        return { reason: 'The merged revision or target changed during verification' };
      if (reason || checkpoint === this.broker.findingCheckpoint(task.id))
        return { pr, reason, checkpoint };
    }
    return { reason: 'Published findings changed. Verify the merged result again.' };
  }

  private async reviewedMergeBlocker(task: Task, observed: PullRequest) {
    if (
      task.fixSave ||
      task.pendingFix ||
      (task.pendingAuthorHead && task.pendingAuthorHead !== observed.head)
    )
      return 'The merged PR has not accounted for the saved worker changes';
    if (
      !task.reviewFinished ||
      task.snapshot?.status !== 'published' ||
      task.snapshot.comments.length ||
      !sameRevision(task.snapshot.revision, task.revision)
    )
      return 'Waiting for published review on the merged revision';
    const provider = this.provider(prRef(task));
    try {
      const published = task.review && (await this.broker.readCurrentReview(task, [], provider));
      if (published?.status !== 'published' || !sameRevision(published.revision, task.revision))
        return 'Waiting for published review on the merged revision';
      if (published.comments.length || !(await this.completedReviewFindingsCurrent(task)))
        return 'Published findings need verification on the merged revision.';
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'feedback_unconfirmed') throw error;
      return 'Published findings could not be confirmed. Verify the merged result.';
    }
  }

  // The merged revision stays pinned while the owner can verify the result.
  waitOnMergedRevision(task: Task, pr: PullRequest, blocker?: string) {
    task.pr = pr;
    const reason = blocker ?? (pr.checks === 'missing' ? mergedChecksMissing : mergedChecksWaiting);
    if (task.state === 'awaiting_merge' && task.reason === reason) this.store.saveTask(task);
    else this.state(task, 'awaiting_merge', reason);
  }

  private async reconcileLocked(id: string, publication?: ReviewSnapshot): Promise<Task> {
    let task = this.store.getTask(id);
    if (task.fixSave) return task;
    if (task.state === 'paused' || isTicket(task) || this.reviewWaitingForResources(task))
      return task;
    if (
      this.heldMergeReviewId(task) ||
      (task.mergeVerificationActive && task.previousPublishedReview)
    ) {
      if (task.state === 'awaiting_checks' || task.state === 'awaiting_plan_approval') {
        const pr = await this.broker.readReviewPR(task);
        if (await this.confirmHeldMerge(task, pr)) await this.finish(task);
      }
      return task;
    }
    if (
      task.draftStart ||
      task.reviewAdmission ||
      (task.state === 'queued' && task.mergeVerificationRequest)
    )
      return task;
    if (task.state === 'awaiting_publication' && task.partialReview) return task;
    const provider = this.provider(prRef(task));
    const publicationCheckpoint = publication && this.broker.findingCheckpoint(id);
    let pr = await this.broker.readReviewPR(task, provider);
    task = this.store.getTask(id);
    const routed = await this.resumePublicationMerge(task, pr);
    if (routed) return routed;
    if (task.ref.provider === 'github' && (await this.conflictingObservedMerge(task, pr)))
      return task;
    pr = (await this.retireIncludedFix(task, pr)) ?? pr;
    if (publication && publicationCheckpoint !== this.broker.findingCheckpoint(id))
      publication = undefined;
    if (
      task.reviewLimitResume &&
      (task.reason === draftInspectionRequired ||
        !this.matchesReviewLimitRevision(task, pr, task.reviewLimitResume.revision))
    )
      return this.holdMovedReviewLimit(task, pr, provider);
    if (task.pendingFix || (task.state === 'awaiting_push' && savedFixToSubmit(task))) {
      await this.checkSavedFix(task, pr);
      return task;
    }
    if (pr.state === 'merged') {
      if (
        task.state === 'awaiting_merge' &&
        task.revision?.head === pr.head &&
        task.pr?.targetBranch === pr.targetBranch
      ) {
        if (await this.acceptObservedMerge(task, pr))
          this.finishReviewedTask(task, 'Merged on GitHub');
        return task;
      }
      if (
        task.state === 'complete' ||
        this.store.activeJobs(id).some((job) => job.kind === 'verify_merge')
      )
        return task;
      if (
        samePullRequestTarget(task.pr, pr) &&
        sameRevision(task.verifiedMerge, pr) &&
        sameReviewTarget(task.pr, pr) &&
        task.verifiedMerge?.mergeCommit === pr.mergeCommit &&
        ['awaiting_checks', 'awaiting_plan_approval'].includes(task.state)
      ) {
        task.pr = pr;
        await this.finish(task);
        return task;
      }
    }
    if (pr.state !== 'open') {
      this.onCancel(id);
      this.store.cancelJobs(id);
      task.generation++;
      this.state(task, 'needs_input', `PR is ${pr.state}; automatic work stopped`);
      return task;
    }
    if (
      (publication || !sameRevision(task.revision, pr)) &&
      (await this.advancePublishedReview(task, pr, publication))
    )
      return task;
    const action = this.prAction(task, pr);
    if (action.kind === 'repair') {
      await this.applyRepair(task, pr, action);
      return task;
    }
    if (
      action.kind === 'confirm-merge' ||
      action.kind === 'continue-repair' ||
      action.kind === 'finish-running-review'
    )
      return task;
    if (action.kind === 'target-changed') {
      if (
        task.state === 'needs_input' &&
        task.reason === 'The PR branches changed. Inspect the task before restarting review.'
      )
        return task;
      this.onCancel(id);
      this.store.cancelJobs(id);
      task.generation++;
      this.state(
        task,
        'needs_input',
        'The PR branches changed. Inspect the task before restarting review.',
      );
      return task;
    }
    if (action.kind === 'inspect-repair') {
      this.onCancel(id);
      this.store.cancelJobs(id);
      task.generation++;
      task.resumeState = 'fixing';
      this.state(
        task,
        'needs_input',
        'The PR changed during conflict resolution. Inspect the preserved worker copy.',
      );
      return task;
    }
    if (staleConflictPreparation(task)) {
      if (action.kind === 'refresh') {
        if (await this.refreshConflictFeedback(task, pr)) return task;
        this.store.transaction(() => {
          this.recordObsoleteConflict(task, pr);
          this.invalidate(task, pr);
          this.state(task, 'queued', 'New revision is ready for review');
        });
      }
      return task;
    }
    const checkFixBase =
      action.kind === 'check-fix-base' ||
      (action.kind === 'refresh' &&
        task.state === 'needs_input' &&
        task.resumeState === 'fixing' &&
        task.inputRequest?.role === 'author' &&
        task.inputRequest.generation === task.generation &&
        !!this.carriedFixRecovery(task, pr));
    if (checkFixBase) {
      const unstartedPlan =
        this.acceptedConflictPublication(task, pr) &&
        this.store.activeJobs(task.id).some((job) => this.isUnstartedConflict(task, job));
      const canContinue = unstartedPlan
        ? await this.targetAdvancedForFix(task, pr)
        : await this.fixCanContinueOnAdvancedBase(task, pr);
      if (canContinue) return task;
    }
    if (action.kind === 'check-plan-base' && (await this.canContinueReviewPlan(task, pr)))
      return task;
    if (
      action.kind === 'refresh' ||
      action.kind === 'check-fix-base' ||
      action.kind === 'check-plan-base'
    ) {
      if (
        task.partialReview &&
        task.snapshot?.status === 'published' &&
        (await this.refreshConflictFeedback(task, pr, targetDivergenceRecheckReason))
      )
        return task;
      await this.changeReviewRevision(task, pr);
      return task;
    }
    const carried = this.carriedFixRecovery(task, pr);
    task.pr = pr;
    if (this.store.busy(id)) return task;
    if (!task.review) {
      this.store.saveTask(task);
      return task;
    }
    const snapshot = publication ?? (await this.readReviewForReconciliation(task));
    if (!snapshot) return task;
    if (carried && !sameRevision(carried.revision, task.revision)) {
      if (!matchesRecoveryPublication(snapshot, carried))
        this.recheckChangedFeedback(task, pr, snapshot);
      return task;
    }
    if (task.snapshot && JSON.stringify(task.snapshot) !== JSON.stringify(snapshot))
      this.store.event(id, 'review.changed', {
        previous: task.snapshot,
        current: snapshot,
      });
    if (
      task.state === 'awaiting_publication' &&
      snapshot.status === 'published' &&
      sameRevision(snapshot.revision, task.revision)
    ) {
      await this.advancePublishedReview(task, pr, snapshot);
      return this.store.getTask(id);
    }
    if (
      !task.reviewedDraft &&
      task.reviewFinished &&
      this.broker.hasReviewObservation(task, task.review)
    )
      task.reviewedDraft = this.reviewedPublication(task);
    task.snapshot = snapshot;
    if (!sameRevision(snapshot.revision, task.revision)) {
      this.state(task, 'needs_input', mismatchedDraftRevision);
      return task;
    }
    if (snapshot.status === 'partial' || snapshot.status === 'missing') {
      this.state(
        task,
        'needs_input',
        snapshot.status === 'partial'
          ? 'Native review was partially published or contains untracked notes. Inspect it before continuing.'
          : 'Native review was removed or dismissed. Inspect it before continuing.',
      );
      return task;
    }
    if (
      task.state === 'awaiting_merge' ||
      task.state === 'awaiting_checks' ||
      task.state === 'awaiting_plan_approval'
    ) {
      if (await this.confirmReviewCompletion(task, pr, snapshot)) {
        task.snapshot = snapshot;
        if (task.state === 'awaiting_merge' && autoMergeRequested(this.store, task))
          this.store.saveTask(task);
        else await this.finish(task);
      }
    } else {
      task.snapshot = snapshot;
      this.store.saveTask(task);
    }
    return this.store.getTask(id);
  }
  // Keep the original PR identity pinned until the provider confirms the saved head.
  private savedFixDiffReady(task: Task, pr: PullRequest) {
    const original = task.pendingFix?.revision ?? task.revision;
    return (
      task.ref.provider !== 'arcadia' ||
      pr.head === original?.head ||
      (pr.diffHead === pr.head && !!pr.revisionId && pr.revisionId !== original?.revisionId)
    );
  }

  private async checkSavedFix(task: Task, pr: PullRequest, resume = false): Promise<boolean> {
    const head = task.pendingAuthorHead;
    const original = task.pendingFix?.revision ?? task.revision;
    if (!head || !original)
      throw new AppError('missing_fix', 'The saved fix or its original revision is missing');
    if (!task.pendingFix) {
      task.pendingFix = { revision: original };
      this.store.saveTask(task);
    }
    const sameTarget = sameOpenTarget(task.pr, pr) && (!pr.draft || !task.fixingMergeConflict);
    if (task.revision?.head === head) {
      if (sameTarget && sameRevision(task.revision, pr)) {
        if (resume) this.state(task, 'queued', 'New revision is ready for review');
      } else if (
        sameTarget &&
        pr.head === head &&
        !task.review &&
        !task.draftStart &&
        task.ref.provider === 'github' &&
        (await this.provider(prRef(task)).targetAdvanced?.(
          prRef(task),
          task.revision.base,
          pr.base,
        )) === true
      ) {
        this.store.transaction(() => {
          this.invalidate(task, pr);
          this.state(
            task,
            'queued',
            'Target advanced. Reviewing the saved fix against the new base.',
          );
        });
      } else this.holdSavedFix(task, pr);
      return false;
    }
    const sameBase = pr.base === original.base && pr.start === original.start;
    const compatibleBase =
      sameBase ||
      (task.ref.provider === 'github' &&
        sameTarget &&
        (pr.head === head || pr.head === original.head) &&
        (await this.provider(prRef(task)).targetAdvanced?.(prRef(task), original.base, pr.base)) ===
          true);
    if (sameTarget && pr.head === head && compatibleBase && !this.savedFixDiffReady(task, pr)) {
      if (!task.pendingFix.attempted) {
        task.pendingFix.attempted = true;
        task.pendingFix.confirmUntil = confirmationDeadline();
        this.store.saveTask(task);
      }
      const reason = `Waiting for Arcanum to prepare the diff for saved fix ${head}.`;
      if (task.state !== 'awaiting_push' || task.reason !== reason)
        this.state(task, 'awaiting_push', reason);
      return false;
    }
    if (sameTarget && pr.head === head && compatibleBase) {
      const old = task.review;
      const previous = task.snapshot;
      const snapshot =
        old && !task.reviewFinished ? await this.broker.readObservedReview(task, old) : undefined;
      const refused = this.hasRefusedDraft(task) ? task.draftStart : undefined;
      this.store.transaction(() => {
        const receiptId =
          task.pendingFix?.receiptId ?? legacySavedFixReceipt(this.store, task, original, head);
        this.invalidate(task, pr, false);
        if (receiptId !== undefined)
          this.store.event(task.id, 'author.fix_confirmed', { receiptId, revision: task.revision });
        task.pendingAuthorHead = head;
        if (refused) {
          this.prepareGitHubDraft(
            task,
            pr,
            refused.retry,
            refused.clarification,
            refused.previousPublishedReview,
          );
          task.draftStart!.owner = refused.owner;
          task.draftStart!.refusedMarker = refused.refusedMarker ?? refused.marker;
          this.store.saveTask(task);
          return;
        }
        if (old && snapshot && this.broker.reviewBlocksReplacement(task, old, snapshot)) {
          task.review = old;
          task.snapshot = snapshot.readUnavailable ? previous : snapshot;
          this.state(
            task,
            'needs_input',
            `Saved fix ${head} is on the PR. Inspect the earlier draft review ${old.id} before starting another review.`,
          );
        } else {
          this.state(task, 'queued', 'New revision is ready for review');
        }
      });
      return false;
    }
    if (
      sameTarget &&
      pr.head === original.head &&
      compatibleBase &&
      original.revisionId === pr.revisionId
    ) {
      if (!task.pendingFix.attempted) return true;
      if (task.pendingFix.confirmUntil && task.pendingFix.confirmUntil > now()) {
        const reason = `Waiting for the PR to confirm saved fix ${head}.`;
        if (task.state !== 'awaiting_push' || task.reason !== reason)
          this.state(task, 'awaiting_push', reason);
        return false;
      }
      if (resume) return true;
      task.resumeState = 'awaiting_push';
      this.state(task, 'needs_input', unconfirmedFix(head, pr.head));
      return false;
    }
    this.holdSavedFix(task, pr);
    return false;
  }

  private holdSavedFix(task: Task, pr: PullRequest) {
    const original = task.revision!;
    task.resumeState = 'awaiting_push';
    this.state(
      task,
      'needs_input',
      `Saved fix ${task.pendingAuthorHead} is preserved. PR is ${pr.state} at ${pr.head} (base ${pr.base}, target ${pr.targetBranch}); expected ${original.head} (base ${original.base}, target ${task.pr?.targetBranch}). Inspect the target and submission outcome.`,
    );
  }

  async submitSavedFix(id: string, push: (task: Task, head: string) => Promise<void>) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id);
      const head = task.pendingAuthorHead;
      if (
        task.state !== 'awaiting_push' ||
        task.fixSave ||
        !task.revision ||
        !head ||
        head === task.revision.head ||
        this.store.busy(id)
      )
        return;
      const provider = this.provider(prRef(task));
      if (!(await this.checkSavedFix(task, await this.broker.readReviewPR(task, provider)))) return;
      if (task.fixingMergeConflict && !autoMergeEnabled(this.store, task)) {
        task.resumeState = 'awaiting_push';
        this.state(
          task,
          'needs_input',
          'Auto-merge is disabled. The saved conflict resolution is waiting for submission.',
        );
        return;
      }
      const feedback = this.savedFixFeedback(task, head);
      if (
        feedback === null ||
        (feedback && !(await this.matchesPublishedFixFeedback(task, feedback)))
      ) {
        task.resumeState = 'awaiting_push';
        this.state(
          task,
          'needs_input',
          `Saved fix ${head} is preserved. The published review changed before submission.`,
        );
        return;
      }
      task.pendingFix = {
        ...task.pendingFix,
        revision: task.pendingFix?.revision ?? task.revision,
        attempted: true,
        confirmUntil: confirmationDeadline(),
      };
      this.store.saveTask(task);
      try {
        await push(task, head);
        task.pendingFix.confirmUntil = confirmationDeadline();
        this.store.transaction(() => {
          this.store.saveTask(task);
          this.store.event(id, 'author.submitted', { head, pushed: true });
        });
      } catch (error) {
        if (error instanceof AppError && error.code === 'fix_before_push') {
          task.pendingFix.attempted = false;
          delete task.pendingFix.confirmUntil;
          task.resumeState = 'awaiting_push';
          this.state(
            task,
            'needs_input',
            `Saved fix ${head} is preserved. ${redact(error.message)}`,
          );
          return;
        }
        this.store.event(id, 'author.submission_uncertain', { head, error: redact(String(error)) });
      }
      await this.checkSavedFix(task, await this.broker.readReviewPR(task, provider));
    });
  }

  private hasUnverifiedDraftSources(task: Task, verified: Set<string>, feedback = task.feedback) {
    const decisions = this.store.decisions(task.id);
    const suspect = this.broker.unconfirmedDeletionIds(task);
    const observed =
      (task.review && this.broker.hasReviewObservation(task, task.review)) ||
      !!task.previousPublishedReview;
    return (
      feedback?.comments.some(
        (comment) =>
          !verified.has(comment.id) &&
          !decisions.some(
            (decision) =>
              decision.commentId === comment.id &&
              ((['withdrawn', 'deferred', 'rejected'].includes(decision.outcome) &&
                !suspect.has(comment.id)) ||
                (decision.outcome === 'verified' &&
                  decision.head === task.revision?.head &&
                  (decision.commentDigest
                    ? decision.commentDigest === reviewFindingDigest(comment)
                    : !observed))),
          ),
      ) ?? false
    );
  }
  setFeedback(task: Task, snapshot: ReviewSnapshot, handle = task.review) {
    task.feedback = snapshot;
    task.feedbackReview = handle;
  }

  async refreshFindingEvidence(
    task: Task,
    job: FindingEvidence,
    recheckAdmission = false,
    confirmedRecheck?: RecheckAdmission,
  ): Promise<ReviewSnapshot[]> {
    if (job.kind !== 'review' && job.kind !== 'verify_merge') return [];
    let latest = job.publishedFindingReviews
      ? job.publishedFindingReview
      : (confirmedRecheck?.review ??
        job.publishedFindingReview ??
        (await this.broker.feedbackHandle(task)));
    const cached = task.feedback;
    const savedHandle = task.feedbackReview;
    if (
      !latest &&
      !job.publishedFindingReviews &&
      cached?.status === 'published' &&
      savedHandle &&
      !sameRevision(cached.revision, savedHandle.revision) &&
      !this.broker.hasUnmatchedReviewLink(task, cached, savedHandle.id)
    ) {
      // The author cache can survive a conflict handoff with an outdated pin.
      // Reconstruct from the original publication only if it accounts for every cached ID.
      const recorded = this.broker.recordedFindings(task, savedHandle);
      if (
        recorded.publicationConfirmed &&
        cached.comments.every(({ id }) => recorded.known.includes(id))
      )
        latest = savedHandle;
    }
    const previous = task.previousPublishedReview;
    if (!latest && !job.publishedFindingReviews && cached?.status === 'published')
      latest = [task.feedbackRecheckReview, previous].find(
        (handle) =>
          handle &&
          sameRevision(cached.revision, handle.revision) &&
          !this.broker.hasUnmatchedReviewLink(task, cached, handle.id) &&
          (cached.authorId === handle.authorId || !handle.authorId),
      );
    if (!latest && !job.publishedFindingReviews && cached?.status === 'published' && task.pr) {
      const handle = identifyPublishedFeedback(this.store, task, cached);
      if (
        handle &&
        handle.revision.head !== task.pr.head &&
        !this.broker.hasUnmatchedReviewLink(task, cached, handle.id)
      )
        latest = handle;
    }
    if (!latest && task.feedback?.comments.length && !job.publishedFindingReviews)
      throw new AppError(
        'feedback_unconfirmed',
        'The native publication of earlier findings could not be identified.',
      );
    const handles = new Map<string, ReviewHandle>();
    if (latest) handles.set(latest.id, latest);
    if (job.publishedFindingReviews) {
      for (const handle of job.publishedFindingReviews) handles.set(handle.id, handle);
    } else {
      for (const handle of [...(task.earlierPublishedReviews ?? []), previous])
        if (handle && handle.revision.head === task.revision?.head) handles.set(handle.id, handle);
      for (const publication of this.broker.earlierPublications(task)) {
        if (publication.reviewId && handles.has(publication.reviewId)) continue;
        const handle = this.broker.publicationHandle(task, publication);
        if (!handle)
          throw new AppError(
            'feedback_unconfirmed',
            'An earlier native publication could not be identified.',
          );
        handles.set(handle.id, handle);
      }
    }
    const laterFindings = new Map<string, Map<string, string>>();
    const observePrevious: PublishedFindingObserver = (handle, comments, missingId) => {
      if (missingId)
        throw new AppError(
          'published_findings_changed',
          `Could not confirm finding ${missingId} in review ${handle.id}. Read the published findings again.`,
        );
      if (!comments.length) return;
      const versions = laterFindings.get(handle.id) ?? new Map<string, string>();
      for (const comment of comments) versions.set(comment.id, findingVersion(comment));
      laterFindings.set(handle.id, versions);
    };
    const readFindingReview = async (handle: ReviewHandle) => {
      const pr = task.pr;
      if (pr && handle.revision.head !== pr.head) {
        const archived = this.store.setting<ReviewSnapshot>(
          'review.archive:' + task.id + ':' + handle.id,
        );
        if (archived?.status === 'published' && sameRevision(archived.revision, handle.revision)) {
          const key = historicalPublicationChangeKey(task, pr, handle, archived);
          const validation = this.store.setting(key);
          if (validation === true) return;
          if (validation === 'incomplete' || validation === false) {
            const refreshed = await readHistoricalPublication(
              this.store,
              task,
              pr,
              this.provider(prRef(task)),
              handle,
              archived,
            );
            if (refreshed || this.store.setting(key) === true) return refreshed;
            throw new GitHubRetryError(
              'github_read_unavailable',
              'Waiting for GitHub to return the known published review comments',
              Date.now() + 15000,
              false,
              503,
            );
          }
        }
      }
      const recorded = this.broker.recordedFindings(task, handle, latest?.id === handle.id);
      const known = [...new Set([...recorded.known, ...(job.reviewFindingIds?.[handle.id] ?? [])])];
      const { minimumCount } = recorded;
      const checkingMerge = job.kind === 'verify_merge';
      const current = checkingMerge && task.review?.id === handle.id;
      if (!current) {
        const source = task.feedbackRecheckReview;
        return this.broker.readPublishedFindings(
          task,
          handle,
          { known, minimumCount },
          observePrevious,
          {
            allowMissing:
              recheckAdmission &&
              job.kind === 'review' &&
              !!task.pr &&
              needsFeedbackRecheck(task, task.pr) &&
              source?.id === handle.id &&
              sameRevision(source.revision, handle.revision),
            confirmedComments:
              confirmedRecheck?.review.id === handle.id &&
              sameRevision(confirmedRecheck.review.revision, handle.revision)
                ? confirmedRecheck.comments
                : undefined,
          },
        );
      }
      const native = await this.broker.readCurrentReview(task, known, undefined, observePrevious);
      const ids = new Set(native.comments.map((comment) => comment.id));
      const expectsPublished =
        known.length > 0 || minimumCount > 0 || task.snapshot?.status === 'published';
      if (
        !sameRevision(native.revision, handle.revision) ||
        native.status === 'missing' ||
        native.status === 'partial' ||
        (expectsPublished && native.status !== 'published') ||
        ids.size < minimumCount ||
        known.some((id) => !ids.has(id))
      )
        throw new AppError(
          checkingMerge ? 'published_review_unavailable' : 'feedback_unconfirmed',
          `Could not confirm the recorded findings in review ${handle.id}. Its last snapshot was preserved.`,
        );
      return native;
    };
    const read = new Map<string, ReviewSnapshot>();
    for (const handle of handles.values()) {
      try {
        const snapshot = await readFindingReview(handle);
        if (snapshot) read.set(handle.id, snapshot);
        laterFindings.delete(handle.id);
      } catch (error) {
        // An unavailable unrelated publication cannot prevent a pinned feedback
        // recheck. Keep its handle so publishing a full result still checks it.
        if (
          !confirmedRecheck ||
          handle.id === confirmedRecheck.review.id ||
          (!(error instanceof GitHubRetryError) &&
            !(error instanceof AppError && error.code === 'feedback_unconfirmed'))
        )
          throw error;
      }
    }
    const mergeHandle = job.kind === 'verify_merge' ? task.review : undefined;
    let mergeSnapshot = mergeHandle && read.get(mergeHandle.id);
    if (mergeHandle && !mergeSnapshot) {
      mergeSnapshot = await readFindingReview(mergeHandle);
      laterFindings.delete(mergeHandle.id);
    }
    // A shared provider list can update an earlier publication while reading a
    // different review. Do not hand off or accept a snapshot behind that read.
    for (const [id, observed] of laterFindings) {
      const versions = this.findingVersions([read.get(id)]);
      if ([...observed].some(([commentId, version]) => versions[commentId] !== version))
        throw new AppError(
          'published_findings_changed',
          'Published findings changed while reading other reviews. Read the updated findings again.',
        );
    }
    job.publishedFindingReview = latest;
    job.publishedFindingReviews = [...handles.values()];
    job.findingVersions = this.findingVersions([...read.values()]);
    job.mergeFindingVersions = this.findingVersions([mergeSnapshot]);
    delete job.mergeFindingReview;
    if (task.pr) this.excludeChangedHistoricalFeedback(task, task.pr);
    const newest = latest && read.get(latest.id);
    if (newest?.status === 'published') this.setFeedback(task, newest, latest);
    if (mergeHandle && mergeSnapshot) {
      task.snapshot = mergeSnapshot;
      if (mergeSnapshot.status === 'published') {
        read.set(mergeHandle.id, mergeSnapshot);
        job.mergeFindingReview = mergeHandle;
      }
    }
    // Retain attribution for IDs first seen in this run as well as archived IDs.
    job.reviewFindingIds = Object.fromEntries(
      [...read].map(([id, snapshot]) => [
        id,
        snapshot.status === 'missing' ? [] : snapshot.comments.map((comment) => comment.id),
      ]),
    );
    return [...read.values()].filter(({ status }) => status === 'published');
  }

  private findingVersions(snapshots: (ReviewSnapshot | undefined)[]) {
    return Object.fromEntries(
      snapshots.flatMap((snapshot) =>
        snapshot?.status === 'published'
          ? snapshot.comments.map((c) => [c.id, findingVersion(c)])
          : [],
      ),
    );
  }

  private async currentFindingEvidence(
    task: Task,
    ...args: [job: Job, capture: true] | [job: FindingEvidence]
  ) {
    const [job, capture] = args;
    const before = job.findingVersions ?? this.findingVersions([task.feedback]);
    const beforeMerge = job.mergeFindingVersions ?? this.findingVersions([task.snapshot]);
    const current = { ...job };
    const confirmedRecheck =
      args.length === 2 && args[0].kind === 'review'
        ? this.confirmedRecheckAdmission(task, args[0])
        : undefined;
    let evidence: ReviewSnapshot[] | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const checkpoint = this.broker.findingCheckpoint(task.id);
      evidence = await this.refreshFindingEvidence(task, current, false, confirmedRecheck).catch(
        (error: unknown) => {
          if (error instanceof AppError && error.code === 'published_findings_changed')
            return undefined;
          throw error;
        },
      );
      if (!evidence || checkpoint === this.broker.findingCheckpoint(task.id)) break;
      evidence = undefined;
    }
    if (!evidence) return;
    const observed = new Set(current.publishedFindingReviews?.map((handle) => handle.id));
    if (
      this.broker
        .earlierPublications(task)
        .some(({ reviewId }) => !reviewId || !observed.has(reviewId))
    )
      return;
    const matches = (before: Record<string, string>, after: Record<string, string> = {}) =>
      Object.entries(after).every(([id, version]) => before[id] === version) &&
      Object.keys(before).length === Object.keys(after).length;
    if (
      matches(before, current.findingVersions) &&
      matches(beforeMerge, current.mergeFindingVersions)
    ) {
      if (capture) Object.assign(job, current);
      return evidence;
    }
    if (args.length === 2) {
      // Preserve IDs observed during acceptance without changing the versions the agent saw.
      Object.assign(job, {
        publishedFindingReview: current.publishedFindingReview,
        publishedFindingReviews: current.publishedFindingReviews,
        mergeFindingReview: current.mergeFindingReview,
        reviewFindingIds: current.reviewFindingIds,
      });
      this.store.saveJob(args[0]);
    }
  }

  confirmedRecheckAdmission(task: Task, job: Job): RecheckAdmission | undefined {
    const target = reviewTarget(task);
    if (
      !target ||
      !task.revision ||
      !task.pr ||
      !needsFeedbackRecheck(task, task.pr) ||
      job.generation !== task.generation
    )
      return;
    const row = this.store.db
      .prepare(
        `SELECT data FROM events WHERE task_id=? AND run_id=? AND type='review.feedback_admitted'
         AND json_extract(data,'$.publicationEvidence')=1
         AND json_extract(data,'$.generation')=? AND json_extract(data,'$.target')=?
         AND json_extract(data,'$.review.revision.head')=? ORDER BY id DESC LIMIT 1`,
      )
      .get(task.id, job.id, task.generation, target, task.revision.head);
    if (typeof row?.data === 'string') return JSON.parse(row.data) as RecheckAdmission;
  }

  async completedReviewFindingsCurrent(task: Task) {
    const receipt = task.completedReview;
    if (
      receipt &&
      (receipt.reviewId !== task.review?.id || !sameRevision(receipt.revision, task.revision))
    )
      return false;
    const review = this.completedReviewJob(task);
    if (receipt && !review) return false;
    const earlier = this.broker.earlierPublications(task);
    const known = new Set(review?.publishedFindingReviews?.map((handle) => handle.id));
    if (review?.publishedFindingReview) known.add(review.publishedFindingReview.id);
    if (earlier.some((publication) => !publication.reviewId || !known.has(publication.reviewId)))
      return false;
    if (!review?.findingVersions) {
      const currentPublication =
        task.review &&
        task.feedback?.status === 'published' &&
        task.snapshot?.status === 'published' &&
        (!task.feedbackReview || task.feedbackReview.id === task.review.id) &&
        !this.broker.hasUnmatchedReviewLink(task, task.feedback, task.review.id) &&
        sameRevision(task.feedback.revision, task.snapshot.revision) &&
        feedbackFingerprint(task.feedback) === feedbackFingerprint(task.snapshot);
      return known.size === 0 && (!task.feedback?.comments.length || !!currentPublication);
    }
    return !!(await this.currentFindingEvidence({ ...task }, review));
  }

  private completedReviewJob(task: Task) {
    const receipt = task.completedReview;
    const jobs = this.store.jobs(task.id);
    return receipt
      ? jobs.find((job) => job.id === receipt.runId && job.kind === 'review')
      : jobs.findLast(
          (job) =>
            job.kind === 'review' &&
            job.status === 'completed' &&
            job.generation <= task.generation,
        );
  }

  private async confirmCompletedReview(task: Task) {
    if (!task.reviewFinished || (await this.completedReviewFindingsCurrent(task))) return true;
    task.reviewFinished = false;
    this.state(task, 'needs_input', 'Published findings changed. Retry review before completing.');
    return false;
  }

  private holdUnverifiedFindings(
    task: Task,
    job: Job,
    verified: Set<string>,
    evidence: ReviewSnapshot[],
  ) {
    const coverage = reviewCoverage(this.store, task, evidence, verified);
    if (!coverage.missing.size) return false;
    this.store.transaction(() => {
      const reason = recordCoverageGap(this.store, task, job, coverage);
      this.state(task, 'needs_input', reason);
    });
    return true;
  }

  async checkAutomaticReviewRetry(task: Task) {
    const gap = latestCoverageGap(this.store, task);
    if (!gap?.repeated || !task.pr || !task.revision) return;
    const previous = this.store.job(gap.runId);
    if (!previous || previous.taskId !== task.id || previous.generation !== task.generation) return;
    const current = await this.broker.readReviewPR(task, undefined, { deferMerge: true });
    if (
      current.state !== task.pr.state ||
      current.mergeCommit !== task.pr.mergeCommit ||
      !samePullRequestTarget(task.pr, current) ||
      !sameRevision(task.revision, current)
    )
      return;
    // A native edit can change the evidence without moving either branch.
    const evidence = await this.currentFindingEvidence({ ...task }, previous);
    if (!evidence || requiredDigest(reviewCoverage(this.store, task, evidence)) !== gap.required)
      return;
    if (latestCoverageGap(this.store, this.store.getTask(task.id))?.runId !== previous.id)
      throw new AppError('stale_task', 'The task changed while checking review coverage.');
    throw new AppError(
      'review_coverage_repeated',
      'The same published findings were omitted twice. Do not retry automatically without changed evidence. ' +
        gap.reason,
    );
  }
  finishReviewedTask(
    task: Task,
    reason = 'Current revision reviewed; publication, findings and checks are accounted for',
  ) {
    if (this.holdUncheckedMergeBases(task)) return;
    if (task.pr?.state === 'open' && autoMergeRequested(this.store, task))
      this.state(task, 'awaiting_merge', 'Review complete. Waiting for GitHub to merge the PR.');
    else this.state(task, 'complete', reason);
    if (task.state === 'complete') savePublishedLesson(this.store, task);
  }

  private holdUncheckedMergeBases(task: Task) {
    if (task.pr?.state !== 'merged' || !this.hasUncheckedMergeBases(task, task.pr)) return false;
    delete task.verifiedMerge;
    this.state(
      task,
      'needs_input',
      'The merged comparison base changed. Verify the merged result.',
    );
    return true;
  }

  restoreMergeWaits() {
    for (const task of this.store.tasks())
      if (
        task.state === 'complete' &&
        task.pr?.state === 'open' &&
        autoMergeRequested(this.store, task)
      )
        this.finishReviewedTask(task);
  }

  private async resumeMergeVerification(task: Task) {
    const groupGeneration = task.groupId ? this.store.getGroup(task.groupId).generation : undefined;
    const current = () =>
      this.currentReviewStart(task, true) &&
      (!task.groupId || this.store.getGroup(task.groupId).generation === groupGeneration);
    try {
      const pr = await this.broker.readReviewPR(task);
      const conflicts = await this.conflictingObservedMerge(task, pr);
      if (!current()) return this.store.getTask(task.id);
      if (conflicts)
        throw new AppError('merge_unconfirmed', 'The merged revision changed while paused');
      if (
        pr.state !== 'merged' ||
        !sameReviewTarget(task.pr, pr) ||
        task.revision?.head !== pr.head ||
        task.pr?.mergeCommit !== pr.mergeCommit
      )
        throw new AppError('merge_unconfirmed', 'The merged revision changed while paused');
      if (task.verifiedMerge) {
        if (
          !sameRevision(task.verifiedMerge, pr) ||
          task.verifiedMerge.mergeCommit !== pr.mergeCommit
        )
          throw new AppError(
            'merge_unconfirmed',
            'The completed verification belongs to a different merge',
          );
        if (
          this.heldMergeReviewId(task) ||
          (task.mergeVerificationActive && task.previousPublishedReview)
        ) {
          if (!(await this.confirmHeldMerge(task, pr, true))) return this.store.getTask(task.id);
        } else {
          task.pr = pr;
        }
        delete task.mergeVerificationRequest;
        await this.finish(task);
        return task;
      }
      return await this.queueMergeVerification(task, pr, true);
    } catch (error) {
      if (!isDraftStartRetry(error)) throw error;
      if (!current()) return this.store.getTask(task.id);
      return this.deferReviewRequest(task, 'resume', error);
    }
  }

  private async confirmHeldMerge(task: Task, observed: PullRequest, allowPaused = false) {
    const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
    const checked = task.verifiedMerge;
    let current: Awaited<ReturnType<Engine['readMergePublications']>> | undefined;
    try {
      if (
        !(await this.conflictingObservedMerge(task, observed)) &&
        observed.state === 'merged' &&
        sameRevision(checked, observed) &&
        checked?.mergeCommit === observed.mergeCommit
      )
        current = await this.readMergePublications(task, observed);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'draft_changed') throw error;
    }
    if (
      !this.currentReviewStart(task, allowPaused) ||
      (task.groupId && this.store.getGroup(task.groupId).generation !== group?.generation)
    )
      return false;
    if (
      !current ||
      (current.snapshot &&
        !isDeepStrictEqual(task.snapshot, JSON.parse(JSON.stringify(current.snapshot)))) ||
      (current.previous &&
        !isDeepStrictEqual(task.feedback, JSON.parse(JSON.stringify(current.previous)))) ||
      !isDeepStrictEqual(
        task.earlierPublishedFeedback ?? [],
        JSON.parse(JSON.stringify(current.earlier)),
      )
    ) {
      task.verifiedMerge = undefined;
      task.approvedAt = undefined;
      task.checksWaivedAt = undefined;
      this.state(
        task,
        'needs_input',
        'The merged PR or original review changed. Retry verification.',
      );
      return false;
    }
    task.pr = current.pr;
    return true;
  }

  private async finish(task: Task) {
    const gate = completionGate(task);
    if (gate) {
      if (this.publicationReviewRetry(task)) delete task.mergeVerificationRequest;
      this.state(task, gate.state, gate.reason);
      return;
    }
    if (task.pr?.state === 'open') {
      const checked = await this.confirmOpenReviewSources(task, task.pr);
      if (!checked) return;
      task.pr = checked;
      const latestGate = completionGate(task);
      if (latestGate) {
        if (this.publicationReviewRetry(task)) delete task.mergeVerificationRequest;
        this.state(task, latestGate.state, latestGate.reason);
        return;
      }
    }
    if (task.verifiedMerge) {
      for (let attempt = 0; ; attempt++) {
        const checkpoint = this.broker.findingCheckpoint(task.id);
        if (!(await this.checkMergedFindings(task))) return;
        const checked = this.broker.findingCheckpoint(task.id);
        const confirmed = await this.broker.readReviewPR(task);
        if (
          !task.pr ||
          !sameMergedRevision(task.pr, confirmed) ||
          (task.ref.provider === 'github' && (await this.conflictingObservedMerge(task, confirmed)))
        ) {
          delete task.verifiedMerge;
          this.state(task, 'needs_input', 'The merged revision changed during verification');
          return;
        }
        task.pr = confirmed;
        const updatedGate = completionGate(task);
        if (updatedGate) {
          this.state(task, updatedGate.state, updatedGate.reason);
          return;
        }
        const current = this.broker.findingCheckpoint(task.id);
        if (checkpoint === current) break;
        if (attempt === 1 || checked !== current) {
          delete task.verifiedMerge;
          this.state(
            task,
            'needs_input',
            'Published findings changed. Verify the merged result again.',
          );
          return;
        }
      }
    } else {
      for (let attempt = 0; ; attempt++) {
        const checkpoint = this.broker.findingCheckpoint(task.id);
        if (!(await this.confirmCompletedReview(task))) return;
        if (checkpoint === this.broker.findingCheckpoint(task.id)) break;
        if (attempt === 1) {
          this.state(
            task,
            'needs_input',
            'Published findings changed. Retry review before completing.',
          );
          return;
        }
      }
    }
    if (this.holdUncheckedMergeBases(task)) return;
    if (task.kind === 'plan') task.approvedAt = now();
    if (this.publicationReviewRetry(task)) delete task.mergeVerificationRequest;
    delete task.mergeVerificationActive;
    if (this.heldMergeReviewId(task)) {
      delete task.reviewAdmission;
      delete task.mergedReviewId;
    }
    this.finishReviewedTask(
      task,
      task.verifiedMerge ? 'daddy verified the merged result' : undefined,
    );
  }
  private async checkMergedFindings(task: Task) {
    const verified = task.verifiedMerge;
    if (!verified) return true;
    const known = new Set(verified.publishedFindingReviews?.map((handle) => handle.id));
    const coversPublications = this.broker
      .earlierPublications(task)
      .every((publication) => publication.reviewId && known.has(publication.reviewId));
    const hasEvidence = verified.findingVersions && verified.mergeFindingVersions;
    const noFindings =
      !task.feedback?.comments.length &&
      !(task.snapshot?.status === 'published' && task.snapshot.comments.length);
    try {
      if (
        coversPublications &&
        (hasEvidence || noFindings) &&
        (await this.currentFindingEvidence(task, { ...verified, kind: 'verify_merge' }))
      )
        return true;
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        !['published_review_unavailable', 'feedback_unconfirmed'].includes(error.code)
      )
        throw error;
      const state = task.state === 'awaiting_plan_approval' ? task.state : 'awaiting_checks';
      if (task.state !== state || task.reason !== error.message)
        this.state(task, state, error.message);
      return false;
    }
    delete task.verifiedMerge;
    this.state(task, 'needs_input', 'Published findings changed. Verify the merged result again.');
    return false;
  }

  private enqueueArchitect(
    task: Task,
    recovery: ReviewRecovery,
    clarification?: string,
    actionId?: string,
  ) {
    task.planning ??= {};
    task.reviewRecovery = recovery;
    delete recovery.coordination;
    this.state(
      task,
      'fixing',
      'The task architect is revising the fix plan after two unsuccessful corrections.',
    );
    const job = this.store.enqueue(
      task,
      'author',
      'plan',
      clarification ??
        'Diagnose the recurring published criteria and give the assigned worker a revised, testable fix plan.',
      actionId,
    );
    recovery.runId = job.id;
    this.store.saveTask(task);
  }
  private scheduleReviewRecovery(
    task: Task,
    snapshot: ReviewSnapshot,
    displaced?: Job,
    repair?: { pr: PullRequest; review: ReviewHandle },
  ) {
    if (
      repair &&
      (!sameOpenTarget(task.pr, repair.pr) || snapshot.revision.head !== repair.pr.head)
    )
      return false;
    const evidence = repeatedReviewFindings(this.store, task, snapshot, repair?.review);
    if (!evidence) return false;
    const admissionKey = createHash('sha256')
      .update(
        JSON.stringify([
          evidence.reviewId,
          evidence.branch,
          evidence.targetBranch,
          revisionOf(evidence.revision),
          evidence.fingerprint,
        ]),
      )
      .digest('hex');
    this.store.transaction(() => {
      if (displaced) this.retireRecoveryJob(displaced);
      if (repair) {
        if (!sameRevision(task.revision, repair.pr)) this.invalidate(task, repair.pr, false);
        task.pr = repair.pr;
        task.review = repair.review;
        task.reviewFinished = true;
        task.snapshot = snapshot;
        task.feedback = snapshot;
        task.conflictFeedback = { reviewId: repair.review.id, snapshot };
        delete task.fixingMergeConflict;
      }
      task.noProgress = 0;
      // The journal survives replacement of mutable task state. An automated
      // scheduler may not charge for the same diagnosis twice.
      const prior = this.store.db
        .prepare(
          `SELECT run_id FROM events WHERE task_id=? AND
        type='review.architect_requested' AND json_extract(data,'$.admissionKey')=? ORDER BY id DESC LIMIT 1`,
        )
        .get(task.id, admissionKey);
      if (typeof prior?.run_id === 'string') {
        const recovery = { ...evidence, runId: prior.run_id };
        task.reviewRecovery = recovery;
        const plan = completedArchitectPlan(this.store, task, recovery);
        if (plan) {
          recovery.runId = plan.runId;
          this.assignArchitectPlan(task, recovery, plan.text);
          this.store.event(task.id, 'review.architect_plan_reused', {
            reviewId: recovery.reviewId,
            sourceRunId: plan.runId,
          });
        } else {
          task.resumeState = 'fixing';
          task.generation++;
          this.store.cancelJobs(task.id);
          this.onCancel(task.id);
          this.state(task, 'paused', repeatedArchitectureReason);
          this.store.event(task.id, 'review.architect_loop_blocked', {
            admissionKey,
            reviewId: evidence.reviewId,
            revision: evidence.revision,
          });
        }
        return;
      }
      this.enqueueArchitect(task, { ...evidence, runId: '' });
      this.store.event(
        task.id,
        'review.architect_requested',
        {
          admissionKey,
          fingerprint: evidence.fingerprint,
          reviewId: evidence.reviewId,
          revision: evidence.revision,
          criteria: evidence.criteria,
          attempts: evidence.attempts,
        },
        task.reviewRecovery!.runId,
      );
    });
    return true;
  }
  // Keep the plan bound to the published comparison. The corrected head
  // still needs its own review and CI against the current target.
  async canContinueReviewPlan(task: Task, pr: PullRequest) {
    if (!sameOpenTarget(task.pr, pr)) return false;
    if (task.reviewLimitResume && !sameRevision(pr, task.reviewLimitResume.revision)) return false;
    if (sameRevision(task.revision, pr)) return true;
    const recovery = task.reviewRecovery;
    if (
      !recovery ||
      recovery.reviewId !== task.review?.id ||
      !sameRevision(recovery.revision, task.revision) ||
      recovery.branch !== pr.branch ||
      recovery.targetBranch !== pr.targetBranch ||
      task.conflictFeedback?.reviewId === recovery.reviewId ||
      task.fixingMergeConflict ||
      task.ciRepairRevision
    )
      return false;
    return this.fixCanContinueOnAdvancedBase(task, pr);
  }

  /** Also handles an ordinary fix that was already queued by an older installation. */
  async admitReviewWork(
    job: Job,
    snapshot: ReviewSnapshot,
    pr: PullRequest,
    observedReview?: ReviewHandle,
  ) {
    return this.lock(job.taskId, async () => {
      const task = this.store.getTask(job.taskId);
      if (task.generation !== job.generation || task.state === 'paused') return false;
      const recovery = task.reviewRecovery;
      if (
        job.kind === 'plan' &&
        (!recovery ||
          recovery.plan ||
          recovery.runId !== (job.firstAttemptId ?? job.id) ||
          task.state !== 'fixing')
      )
        return false;
      if (
        job.kind === 'fix' &&
        recovery &&
        !recovery.plan &&
        recovery.reviewId === task.review?.id &&
        sameRevision(recovery.revision, task.review.revision)
      )
        return false;
      if (job.kind === 'plan' && !(await this.canContinueReviewPlan(task, pr))) {
        await this.reconcileLocked(task.id);
        return false;
      }
      if (job.kind === 'plan' && task.reviewLimitResume) {
        const ref = prRef(task),
          provider = this.provider(ref);
        const live = await this.broker.readReviewPR(task, provider);
        if (!this.matchesReviewLimitRevision(task, live, task.reviewLimitResume.revision)) {
          await this.holdMovedReviewLimit(task, live, provider);
          return false;
        }
      }
      // The merge can have a newer base than the publication the architect reads.
      let admittedFeedback = snapshot;
      if (
        recovery &&
        task.review?.id === recovery.reviewId &&
        sameRevision(task.review.revision, recovery.revision) &&
        sameRevision(snapshot.revision, recovery.revision)
      ) {
        const matched = publishedFeedbackForFingerprint(task, snapshot, recovery.fingerprint);
        if (matched) admittedFeedback = matched;
      }
      if (
        (job.kind === 'plan' && !sameRevision(recovery?.revision, snapshot.revision)) ||
        (recovery &&
          task.review?.id === recovery.reviewId &&
          sameRevision(task.review.revision, recovery.revision) &&
          !matchesRecoveryPublication(admittedFeedback, recovery))
      ) {
        this.recheckChangedFeedback(task, pr, snapshot);
        return false;
      }
      if (snapshot.status !== 'published')
        throw new AppError(
          'unpublished_feedback',
          'The published review changed before work started.',
        );
      const handle = observedReview ?? task.review ?? task.feedbackReview;
      this.setFeedback(task, snapshot, handle);
      if (
        job.kind === 'plan' &&
        recovery &&
        !job.actionId &&
        !recovery.coordination &&
        task.review?.id === recovery.reviewId &&
        sameRevision(snapshot.revision, recovery.revision) &&
        task.pr?.branch === recovery.branch &&
        task.pr?.targetBranch === recovery.targetBranch
      ) {
        task.pr = pr;
        const earlier = completedArchitectPlan(this.store, task, recovery);
        if (earlier) {
          this.store.transaction(() => {
            this.retireRecoveryJob(job);
            recovery.runId = earlier.runId;
            this.assignArchitectPlan(task, recovery, earlier.text);
            this.store.event(
              task.id,
              'review.architect_plan_reused',
              { reviewId: recovery.reviewId, sourceRunId: earlier.runId },
              job.id,
            );
          });
          return false;
        }
      }
      if (
        job.kind === 'fix' &&
        task.state === 'fixing' &&
        sameOpenTarget(task.pr, pr) &&
        sameRevision(pr, task.revision)
      ) {
        task.pr = pr;
        if (this.scheduleReviewRecovery(task, snapshot, job)) return false;
      }
      this.store.saveTask(task);
      if (job.kind === 'fix')
        this.store.event(
          task.id,
          'author.feedback_snapshot',
          { ...admittedFeedback, reviewId: handle?.id },
          job.id,
        );
      return true;
    });
  }
  async promotePublishedPartialFix(job: Job, pr: PullRequest) {
    return this.lock(job.taskId, async () => {
      const task = this.store.getTask(job.taskId);
      const review = task.review;
      if (
        task.generation !== job.generation ||
        task.state !== 'fixing' ||
        !sameOpenTarget(task.pr, pr) ||
        task.revision?.head !== pr.head ||
        pr.draft !== false ||
        pr.mergeConflict !== true ||
        !autoMergeEnabled(this.store, task)
      )
        return false;
      const advanced = !sameRevision(task.revision, pr);
      if (task.fixingMergeConflict) {
        const feedback = task.conflictFeedback;
        if (
          !advanced ||
          job.timeoutRetry ||
          !feedback ||
          this.boundConflictReview(task, feedback)?.complete !== false ||
          !(await this.targetAdvancedForFix(task, pr))
        )
          return false;
        return this.applyRepair(
          task,
          pr,
          { kind: 'repair', preparation: 'preserve-checkpoint' },
          { finishingRun: true, replace: job },
        );
      }
      if (
        !task.feedbackRecheck ||
        !task.partialReview ||
        !review ||
        task.partialReview.reviewId !== review.id ||
        task.snapshot?.status !== 'published' ||
        !sameRevision(task.snapshot.revision, review.revision)
      )
        return false;
      const published = this.store.db
        .prepare(
          `SELECT json_extract(data,'$.revision') AS revision
        FROM events WHERE task_id=? AND type='review.findings_published'
        AND json_extract(data,'$.reviewId')=? ORDER BY id DESC LIMIT 1`,
        )
        .get(task.id, review.id);
      if (
        typeof published?.revision !== 'string' ||
        !sameRevision(JSON.parse(published.revision), review.revision) ||
        (advanced && !(await this.fixCanContinueOnAdvancedBase(task, pr)))
      )
        return false;
      return this.applyRepair(
        task,
        pr,
        { kind: 'repair', preparation: 'clean' },
        { finishingRun: true, replace: job },
      );
    });
  }

  requireConflictRepair(task: Task, pr?: PullRequest) {
    if (
      !pr ||
      pr.draft !== false ||
      !sameOpenTarget(task.pr, pr) ||
      !autoMergeEnabled(this.store, task)
    )
      throw new AppError(
        'conflict_repair_unavailable',
        'Check the PR branches and auto-merge setting before resuming conflict resolution.',
      );
  }

  async admitConflictWork(job: Job, pr: PullRequest, prepared = false) {
    return this.lock(job.taskId, async () => {
      const task = this.store.getTask(job.taskId);
      if (
        task.generation !== job.generation ||
        task.state === 'paused' ||
        !task.fixingMergeConflict ||
        !sameOpenTarget(task.pr, pr) ||
        !sameReviewTarget(task.pr, pr)
      )
        return false;
      this.requireConflictRepair(task, pr);
      let feedback = this.conflictPublication(task, pr);
      const recovery = task.reviewRecovery;
      const binding = feedback && this.boundConflictReview(task, feedback);
      const provider = this.provider(prRef(task));
      if (binding && !(await this.publicationRevisionApplies(task, binding.review.revision, pr)))
        throw new AppError(
          'stale_feedback',
          'Cannot confirm that the published review applies to the current target history. Findings awaiting verification: ' +
            (feedback?.snapshot.comments.map((comment) => comment.id).join(', ') ||
              'none recorded'),
        );
      const native =
        binding &&
        feedback &&
        (await this.readConflictPublication(task, binding.review, feedback.snapshot, provider));

      if (binding && native?.status === 'published') {
        if (
          task.feedback &&
          !task.feedbackReview &&
          sameRevision(task.feedback.revision, binding.review.revision) &&
          this.broker.hasUnmatchedReviewLink(task, task.feedback, binding.review.id)
        )
          throw new AppError(
            'feedback_unconfirmed',
            'Could not identify the published review for repair. The author copy was preserved.',
          );
        this.broker.assertPublishedFindings(task, binding.review, native);
      }

      const replayingResult =
        job.quotaStoppedAt ||
        this.store
          .jobs(task.id)
          .some(
            (previous) =>
              previous.generation === job.generation &&
              previous.kind === 'fix' &&
              previous.status === 'failed' &&
              previous.errorCode === 'stale_revision' &&
              (previous.error?.includes(conflictFeedbackChanged) ||
                (previous.quotaReview && previous.error?.includes(quotaReviewChanged))),
          );
      const changedFeedback =
        feedback &&
        binding &&
        native &&
        (native.status !== 'published' ||
          !sameRevision(native.revision, feedback.snapshot.revision) ||
          feedbackFingerprint(native, prepared || !!replayingResult) !==
            feedbackFingerprint(feedback.snapshot, prepared || !!replayingResult) ||
          (recovery?.reviewId === binding.review.id &&
            !matchesRecoveryPublication(native, recovery)));
      const findingCheckpoint = this.broker.findingCheckpoint(task.id);
      let current = pr;
      if (prepared) {
        current = await this.broker.readReviewPR(task, provider);
        if (
          !sameOpenTarget(pr, current) ||
          !sameReviewTarget(pr, current) ||
          current.head !== pr.head ||
          (!sameRevision(pr, current) && !changedFeedback)
        )
          throw new AppError(
            'stale_revision',
            'The PR changed before the queued job started. Reconcile and review the new revision.',
          );
        this.requireConflictRepair(task, current);
        this.broker.assertFindingCheckpoint(task.id, findingCheckpoint);
      }

      if (feedback && binding && native) {
        const { review, complete } = binding;
        if (changedFeedback) {
          if (replayingResult) throw new AppError('stale_revision', conflictFeedbackChanged);
          this.recheckChangedFeedback(task, current, native, undefined, review);
          return false;
        }
        if (recovery?.reviewId === review.id && !recovery.plan) return false;
        if (
          !prepared &&
          task.state === 'fixing' &&
          complete &&
          this.scheduleReviewRecovery(task, native, job, { pr: task.pr!, review })
        )
          return false;
        feedback = {
          reviewId: review.id,
          snapshot: prepared ? native : feedback.snapshot,
          marker: review.marker,
        };
      }
      this.store.transaction(() => {
        task.conflictFeedback = binding ? (feedback ?? null) : null;
        if (prepared && feedback && binding) {
          task.feedback = feedback.snapshot;
          task.conflictFeedbackReview = binding.review;
        }
        this.store.saveTask(task);
        if (!prepared)
          this.store.event(
            task.id,
            'author.conflict_preparing',
            {
              revision: task.revision,
              checkpoint: task.conflictCheckpoint,
              target: reviewTarget(task),
            },
            job.id,
          );
        if (prepared && feedback && binding)
          this.store.event(task.id, 'author.conflict_feedback', feedback, job.id);
      });
      return true;
    });
  }

  private conflictPublication(task: Task, pr: PullRequest) {
    if (!sameOpenTarget(task.pr, pr) || !sameReviewTarget(task.pr, pr)) return null;
    const feedback =
      task.conflictFeedback === undefined
        ? legacyConflictFeedback(this.store, task)
        : task.conflictFeedback;
    if (feedback?.snapshot.revision.head === pr.head) return feedback;
    if (task.conflictFeedback === null) return null;
    const ref = prRef(task);
    if (ref.provider !== 'github' || !this.provider(ref).reviewAccount) return null;
    const review = this.observedConflictReview(task);
    if (review && task.feedback)
      return { reviewId: review.id, snapshot: task.feedback, marker: review.marker };
    return null;
  }

  private boundConflictReview(task: Task, feedback: NonNullable<Task['conflictFeedback']>) {
    if (task.review?.id === feedback.reviewId)
      return { review: task.review, complete: task.reviewFinished && !task.partialReview };
    const published = conflictReviewHandle(this.store, task, feedback);
    if (published) return published;
    const ref = prRef(task);
    if (!task.conflictFeedbackReview && !this.provider(ref).reviewAccount) return;
    const review = this.observedConflictReview(task);
    if (
      review?.id === feedback.reviewId &&
      sameRevision(review.revision, feedback.snapshot.revision)
    )
      return { review, complete: false };
  }

  private async readConflictPublication(
    task: Task,
    review: ReviewHandle,
    previous: ReviewSnapshot,
    provider: ReviewProvider,
  ) {
    const ref = prRef(task);
    if (ref.provider !== 'github' || !review.authorId || !provider.reviewAccount)
      return this.broker.readObservedReview(task, review, previous, provider);
    const native = await this.broker.readReviewObservation(task, review, previous, provider);
    assertReviewNotDismissed(native);
    if ((await this.broker.readReviewAccount(task, provider)) !== review.authorId)
      throw new AppError(
        'draft_owner_changed',
        'Reconnect the original GitHub account to use the preserved review.',
      );
    return native;
  }

  private async refreshConflictFeedback(task: Task, pr: PullRequest, reason?: string) {
    if (!sameOpenTarget(task.pr, pr) || task.revision?.head !== pr.head) return false;
    const priorConflict = this.conflictPublication(task, pr);
    const feedback =
      priorConflict ??
      (task.partialReview &&
      task.review?.id === task.partialReview.reviewId &&
      task.snapshot?.status === 'published' &&
      task.snapshot.revision.head === pr.head &&
      sameRevision(task.snapshot.revision, task.review.revision)
        ? { reviewId: task.review.id, snapshot: task.snapshot, marker: task.review.marker }
        : null);
    const binding =
      feedback &&
      (priorConflict
        ? this.boundConflictReview(task, feedback)
        : conflictReviewHandle(this.store, task, feedback));
    if (!binding || !feedback) return false;
    const provider = this.provider(prRef(task));
    const native = await this.readConflictPublication(
      task,
      binding.review,
      feedback.snapshot,
      provider,
    );
    const current = await this.broker.readReviewPR(task, provider);
    if (!sameOpenTarget(pr, current) || !sameRevision(pr, current))
      throw new AppError(
        'stale_revision',
        'The PR changed while its published findings were read.',
      );
    const published =
      native.status === 'published' && sameRevision(feedback.snapshot.revision, native.revision);
    if (
      !reason &&
      published &&
      feedbackFingerprint(native) === feedbackFingerprint(feedback.snapshot)
    )
      return false;
    this.recheckChangedFeedback(
      task,
      current,
      published ? native : undefined,
      reason,
      binding.review,
    );
    return true;
  }

  private recordObsoleteConflict(task: Task, pr: PullRequest) {
    if (task.fixingMergeConflict && task.revision?.head === pr.head && sameOpenTarget(task.pr, pr))
      task.obsoleteConflict = { revision: task.revision, checkpoint: task.conflictCheckpoint };
  }

  private recheckChangedFeedback(
    task: Task,
    pr: PullRequest,
    snapshot?: ReviewSnapshot,
    reason = feedbackRecheckReason,
    review = task.review,
  ) {
    this.store.transaction(() => {
      delete task.reviewRecovery;
      this.recordObsoleteConflict(task, pr);
      this.invalidate(task, pr, false);
      if (snapshot?.status === 'published' && snapshot.revision.head === pr.head)
        this.updateRecheckFeedback(task, snapshot);
      task.feedbackRecheck = revisionOf(pr);
      task.feedbackRecheckReview = review?.revision.head === pr.head ? review : undefined;
      if (task.feedbackRecheckReview)
        this.store.event(task.id, 'review.recheck_source', {
          generation: task.generation,
          target: reviewTarget(task),
          review: task.feedbackRecheckReview,
        });
      this.state(task, 'queued', reason);
    });
  }

  private updateRecheckFeedback(task: Task, snapshot: ReviewSnapshot, previous = task.feedback) {
    const ids = new Set(snapshot.comments.map(({ id }) => id));
    task.feedback = {
      ...snapshot,
      comments: [
        ...snapshot.comments,
        ...(previous?.status === 'published' && sameRevision(previous.revision, snapshot.revision)
          ? previous.comments.filter(({ id }) => !ids.has(id))
          : []),
      ],
    };
  }

  async refreshFeedbackForReview(job: Job, pr: PullRequest, onReadRetry?: () => void) {
    return this.lock(job.taskId, async () => {
      const task = this.store.getTask(job.taskId);
      if (task.generation !== job.generation || !sameOpenTarget(task.pr, pr))
        throw new AppError('stale_revision', 'The PR changed before the reviewer started.');
      if (!needsFeedbackRecheck(task, pr)) return task;
      if (job.reviewClaimId)
        this.store.event(
          task.id,
          'review.feedback_admission_started',
          { reviewClaimId: job.reviewClaimId },
          job.id,
        );
      const provider = this.provider(prRef(task));
      const reads = new Map<string, ReviewSnapshot>();
      const readReview = async (review: ReviewHandle) => {
        const cached = reads.get(review.id);
        if (cached) return cached;
        const native = await this.broker.readObservedReview(task, review, undefined, provider);
        reads.set(review.id, native);
        return native;
      };
      let publication: Awaited<ReturnType<typeof recordedRecheckPublication>>;
      let snapshot: ReviewSnapshot | undefined;
      let current: PullRequest;
      let review: ReviewHandle | undefined;
      try {
        publication = await recordedRecheckPublication(this.store, task, job.id, readReview);
        review =
          publication && 'review' in publication
            ? publication.review
            : publication
              ? undefined
              : task.feedbackRecheckReview;
        snapshot = review?.revision.head === pr.head ? await readReview(review) : undefined;
        current = await this.broker.readReviewPR(task, provider);
      } catch (error) {
        if (error instanceof GitHubRetryError) onReadRetry?.();
        throw error;
      }
      if (
        !sameOpenTarget(pr, current) ||
        !sameReviewTarget(pr, current) ||
        current.head !== pr.head ||
        !sameRevision(task.revision, pr) ||
        this.store.getTask(task.id).generation !== job.generation
      )
        throw new AppError(
          'stale_revision',
          'The PR changed while its published findings were read.',
        );
      const recorded = publication && 'review' in publication ? publication : undefined;
      const confirmedComments =
        recorded?.comments ??
        (snapshot?.status === 'published' && sameRevision(snapshot.revision, review?.revision)
          ? recorded?.recoverComments?.(snapshot)
          : undefined);
      if (confirmedComments && task.feedback)
        task.feedback = { ...task.feedback, comments: confirmedComments };
      if (!sameRevision(pr, current)) {
        const advanced =
          task.ref.provider === 'github' &&
          current.draft === false &&
          pr.base !== current.base &&
          (await provider.targetAdvanced?.(prRef(task), pr.base, current.base)) === true;
        if (!advanced || this.store.getTask(task.id).generation !== job.generation)
          throw new AppError(
            'stale_revision',
            'The PR changed while its published findings were read.',
          );
        await this.changeReviewRevision(task, current);
        job.status = 'cancelled';
        job.errorCode = 'review_admission_changed';
        return;
      }
      const refreshed =
        snapshot?.status === 'published' && sameRevision(snapshot.revision, review?.revision)
          ? snapshot
          : undefined;
      if (refreshed) {
        this.updateRecheckFeedback(task, refreshed);
        task.feedbackRecheckReview = review;
      }
      const recordCacheWrite = () => {
        if (job.reviewClaimId && (refreshed || confirmedComments))
          this.store.event(
            task.id,
            'review.feedback_cache_written',
            { reviewClaimId: job.reviewClaimId },
            job.id,
          );
      };
      if (
        this.deferReviewForChecks(
          task,
          job,
          current,
          false,
          recorded && confirmedComments
            ? {
                review: recorded.review,
                comments: confirmedComments,
                recheckEventId: recorded.recheckEventId,
              }
            : undefined,
          recordCacheWrite,
        )
      )
        return;
      if (
        (publication && 'ambiguous' in publication) ||
        (recorded?.count !== undefined && recorded.count > 0 && !confirmedComments)
      ) {
        this.store.transaction(() => {
          recordCacheWrite();
          task.resumeState = 'reviewing';
          job.status = 'cancelled';
          job.errorCode = 'review_admission_changed';
          job.finishedAt = now();
          this.store.saveJob(job);
          this.state(
            task,
            'needs_input',
            'The previous publication has unconfirmed findings. Inspect its saved review before continuing.',
          );
        });
        return;
      }
      this.store.transaction(() => {
        recordCacheWrite();
        if (recorded && confirmedComments)
          this.store.event(
            task.id,
            'review.feedback_admitted',
            {
              generation: task.generation,
              target: reviewTarget(task),
              review: recorded.review,
              recheckEventId: recorded.recheckEventId,
              comments: confirmedComments,
              selectionVerified: true,
              publicationEvidence: true,
            },
            job.id,
          );
        this.store.saveTask(task);
      });
      return task;
    });
  }

  private retireRecoveryJob(job: Job) {
    job.status = 'cancelled';
    job.errorCode = 'recovery_handoff';
    job.finishedAt = now();
    this.store.saveJob(job);
  }
  private assignArchitectPlan(task: Task, recovery: ReviewRecovery, text: string) {
    delete task.reviewLimitResume;
    recovery.plan = redact(text);
    delete recovery.coordination;
    task.noProgress = 0;
    const instruction =
      'Apply the task architect’s revised plan to the published findings. Test the recorded failing and passing paths through their final consumer.';
    if (
      (task.conflictFeedback?.reviewId === recovery.reviewId || task.pr?.mergeConflict === true) &&
      task.pr?.draft === false &&
      autoMergeEnabled(this.store, task) &&
      task.feedback?.status === 'published' &&
      sameRevision(task.feedback.revision, recovery.revision)
    ) {
      const pr = task.pr;
      const feedback = {
        reviewId: recovery.reviewId,
        snapshot: task.feedback,
        marker: task.review?.marker,
      };
      // The completed plan refers to the published comparison. Its worker
      // needs the confirmed merge target to prepare the conflict.
      if (!sameRevision(task.revision, pr)) this.invalidate(task, pr, false);
      task.conflictFeedback = feedback;
      this.queueConflictRepair(task, instruction, { initialConflictBase: pr.base });
      return;
    }
    this.state(task, 'fixing', 'The worker is applying the revised architecture plan.');
    this.store.enqueue(task, 'author', 'fix', instruction);
  }
  private async finishReviewRecovery(task: Task, job: Job, result: AgentResult, pr: PullRequest) {
    const recovery = task.reviewRecovery;
    if (
      !recovery ||
      recovery.runId !== (job.firstAttemptId ?? job.id) ||
      recovery.plan ||
      task.state !== 'fixing' ||
      task.review?.id !== recovery.reviewId ||
      !sameRevision(task.review?.revision, recovery.revision)
    )
      return;
    if (!(await this.canContinueReviewPlan(task, pr))) {
      await this.reconcileLocked(task.id);
      return;
    }
    const native = await this.broker.readObservedReview(task, task.review);
    const confirmed = await this.broker.readReviewPR(task);
    await this.checkQuotaReview(task, job, confirmed, native);
    if (!(await this.canContinueReviewPlan(task, confirmed))) {
      await this.reconcileLocked(task.id);
      return;
    }
    if (
      native.status !== 'published' ||
      !sameRevision(native.revision, recovery.revision) ||
      !publishedFeedbackForFingerprint(task, native, recovery.fingerprint)
    ) {
      if (native.status === 'published') {
        this.recheckChangedFeedback(task, confirmed, native);
      } else {
        task.resumeState = 'fixing';
        this.state(task, 'needs_input', 'The architect could not confirm the published review.');
      }
      return;
    }
    return this.store.transaction(() => {
      this.store.message(task.id, 'author', 'agent', result.summary, job.id, job.id);
      const text = redact(result.summary.trim());
      if (result.checkedHead !== recovery.revision.head || !text || result.status !== 'completed') {
        task.resumeState = 'fixing';
        const question =
          result.checkedHead === recovery.revision.head &&
          requestsHumanInput(result) &&
          (result.question?.trim() || text);
        if (question) {
          recovery.coordination = redact(question);
          this.state(
            task,
            'needs_input',
            recovery.coordination,
            job,
            task.groupId && this.store.getGroup(task.groupId).orchestrated ? 'daddy' : undefined,
          );
        } else
          this.state(
            task,
            'needs_input',
            'The architect did not finish a plan for the pinned revision.',
          );
        return;
      }
      // Complete the architect's job before invalidating the old merge revision.
      // The completion, accepted plan and worker assignment commit together.
      this.store.saveJob({
        ...job,
        deferredResult: undefined,
        status: 'completed',
        finishedAt: now(),
      });
      task.pr = confirmed;
      task.feedback = native;
      this.assignArchitectPlan(task, recovery, text);
      this.store.event(
        task.id,
        'review.architect_planned',
        {
          reviewId: recovery.reviewId,
          revision: recovery.revision,
          criteria: recovery.criteria,
          fingerprint: recovery.fingerprint,
        },
        job.id,
      );
      this.store.event(task.id, 'job.completed', { kind: job.kind }, job.id);
      return true;
    });
  }
  private assignPublishedFindings(task: Task, snapshot: ReviewSnapshot) {
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify(
          snapshot.comments.map((c) => ({
            body: c.body.replace(/<!-- daddyloop:[^>]+ -->/g, ''),
            location: c.location,
          })),
        ),
      )
      .digest('hex');
    task.noProgress = fingerprint === task.lastFeedbackHash ? task.noProgress + 1 : 0;
    task.lastFeedbackHash = fingerprint;
    this.setFeedback(task, snapshot);
    if (this.scheduleReviewRecovery(task, snapshot)) return;
    if (task.noProgress >= task.policy.maxNoProgress)
      this.state(
        task,
        'needs_input',
        'The same findings keep returning; human decision is required',
      );
    else this.queuePublishedFix(task, 'Author is addressing the published review');
  }
  private async readReviewForReconciliation(task: Task) {
    try {
      if (task.review && this.broker.hasReviewObservation(task, task.review))
        return await this.broker.readAttachedReview(task, task.review, task.snapshot);
      return await this.broker.readCurrentReview(task);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'feedback_unconfirmed') throw error;
      this.state(task, 'needs_input', error.message);
    }
  }
  private discardStoppedPublicationRequest(task: Task) {
    if (task.state === 'needs_input' && task.mergeVerificationRequest?.publicationReviewId)
      delete task.mergeVerificationRequest;
  }

  private publicationReviewRetry(task: Task) {
    const request = task.mergeVerificationRequest;
    return task.ref.provider === 'github' &&
      task.state === 'awaiting_publication' &&
      task.reviewFinished &&
      task.review &&
      request?.kind === 'retry' &&
      request.publicationReviewId === task.review.id
      ? request
      : undefined;
  }

  private async resumePublicationMerge(task: Task, observed?: PullRequest) {
    const request = this.publicationReviewRetry(task);
    if (!request || (observed?.state !== 'merged' && !this.hasObservedMerge(task))) return;
    const generation = task.groupId ? this.store.getGroup(task.groupId).generation : undefined;
    const pr =
      observed ??
      (await this.readReviewRoutingPR(
        task,
        this.provider(prRef(task)),
        'retry',
        request.clarification,
      ));
    if (pr?.state === 'merged')
      return this.verifyMergeAfterLookup(task, pr, 'retry', request.clarification, generation);
    return this.store.getTask(task.id);
  }

  private async advancePublishedReview(
    task: Task,
    pr: PullRequest,
    publication?: ReviewSnapshot,
    retry?: { clarification?: string },
  ) {
    if (
      task.state !== 'awaiting_publication' ||
      task.partialReview ||
      !task.review ||
      !sameOpenTarget(task.pr, pr) ||
      this.store.busy(task.id)
    )
      return false;
    const pending = this.publicationReviewRetry(task);
    const routedRead = <T>(read: () => Promise<T>) =>
      this.readReviewRouting(
        task,
        retry || pending ? 'retry' : undefined,
        retry?.clarification ?? pending?.clarification,
        read,
      );
    const snapshot =
      publication ?? (await routedRead(() => this.readReviewForReconciliation(task)));
    if (!snapshot) return true;
    if (snapshot.status !== 'published') return false;
    if (!task.reviewFinished) {
      this.state(
        task,
        'needs_input',
        'The review was not completed successfully; published feedback is held until verification',
      );
      return true;
    }
    if (retry) {
      task.mergeVerificationRequest = {
        kind: 'retry',
        publicationReviewId: task.review.id,
        clarification: retry.clarification,
        retryAt: 0,
        delay: 7500,
      };
      this.store.saveTask(task);
    }
    try {
      if (sameRevision(task.revision, pr)) {
        const checked = await routedRead(() => this.confirmOpenReviewSources(task, pr));
        if (!checked) return true;
        pr = checked;
      }
      if (!(await routedRead(() => this.confirmCompletedReview(task)))) return true;
      const accepted = task.snapshot?.status === 'published' ? task.feedback : undefined;
      if (!(await routedRead(() => this.acceptPublication(task, snapshot, pr, accepted))))
        return true;
      task.snapshot = snapshot;
      this.setFeedback(task, snapshot);
      if (sameRevision(task.revision, pr)) task.pr = pr;
      await this.afterPublishedReview(task, pr, snapshot);
    } catch (error) {
      if (error instanceof AppError && ['draft_changed', 'stale_revision'].includes(error.code)) {
        if (await this.resumePublicationMerge(task)) return true;
      }
      throw error;
    }
    return true;
  }
  private async acceptPublication(
    task: Task,
    snapshot: ReviewSnapshot,
    pr: PullRequest,
    accepted?: ReviewSnapshot,
  ) {
    try {
      if (task.quotaReviewPublication) this.verifyDeliveredPublication(task, pr, snapshot);
      if (
        accepted?.status === 'published' &&
        sameRevision(accepted.revision, snapshot.revision) &&
        draftFingerprint(snapshot) !== draftFingerprint(accepted)
      )
        throw new AppError('draft_changed', draftInspectionRequired);
      await this.broker.confirmPublishedWrite(task, task.review!, snapshot);
      return true;
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'draft_changed') throw error;
      return this.holdReviewPublication(task);
    }
  }
  async confirmReviewCompletion(
    task: Task,
    pr: PullRequest,
    observed?: ReviewSnapshot,
    recheck?: () => void,
  ) {
    // When verification was assigned after an external merge, the merged result is the evidence.
    if (
      pr.state === 'merged' &&
      sameRevision(task.verifiedMerge, pr) &&
      task.verifiedMerge?.mergeCommit === pr.mergeCommit
    )
      return true;
    const review = task.review;
    const snapshot =
      observed ??
      (review && (await this.broker.observeReview(task, review, this.provider(prRef(task)))));
    recheck?.();
    if (
      !review ||
      !task.reviewFinished ||
      !sameOpenTarget(task.pr, pr) ||
      !sameRevision(task.revision, pr) ||
      !sameRevision(review.revision, pr) ||
      snapshot?.status !== 'published' ||
      !sameRevision(snapshot.revision, pr) ||
      snapshot.comments.length ||
      (!!review.authorId && review.authorId !== snapshot.authorId)
    ) {
      return this.holdReviewPublication(task);
    }
    return this.acceptPublication(task, snapshot, pr, task.feedback);
  }

  private holdReviewPublication(task: Task) {
    task.resumeState = 'needs_input';
    this.state(task, 'needs_input', draftInspectionRequired);
    return false;
  }

  private async afterPublishedReview(task: Task, pr: PullRequest, snapshot: ReviewSnapshot) {
    delete task.publicationRetry;
    delete task.feedbackRecheck;
    delete task.feedbackRecheckReview;
    const action = this.prAction(task, pr, { nativeReview: snapshot });
    if (action.kind === 'wait-mergeability') {
      if (task.partialReview) task.partialReview.retryAt = Date.now() + 5000;
      this.store.saveTask(task);
      return;
    }
    if (action.kind !== 'finish' && this.publicationReviewRetry(task))
      delete task.mergeVerificationRequest;
    const partial = task.partialReview;
    this.store.event(
      task.id,
      partial ? 'review.findings_published' : 'review.published',
      partial
        ? {
            reviewId: task.review!.id,
            handle: task.review,
            revision: snapshot.revision,
            comments: snapshot.comments.length,
            snapshot,
          }
        : { reviewId: task.review!.id, handle: task.review, snapshot },
    );
    switch (action.kind) {
      case 'repair':
        if (
          task.reviewFinished &&
          this.scheduleReviewRecovery(task, snapshot, undefined, { pr, review: task.review! })
        )
          return;
        await this.applyRepair(task, pr, action, { snapshot });
        return;
      case 'fix-findings':
        this.assignPublishedFindings(task, snapshot);
        return;
      case 'finish': {
        const retry = this.publicationReviewRetry(task);
        if (retry)
          await this.readReviewRouting(task, 'retry', retry.clarification, () => this.finish(task));
        else await this.finish(task);
        return;
      }
      case 'hold-incomplete': {
        const job = this.store.jobs(task.id).find((j) => j.id === partial!.runId);
        this.state(
          task,
          'needs_input',
          partial!.question || partial!.limitation,
          partial!.question ? job : undefined,
        );
        return;
      }
      case 'refresh':
        await this.changeReviewRevision(task, pr);
        return;
      default:
        throw new AppError(
          'publication_unconfirmed',
          'Waiting for GitHub to confirm publication of the review findings.',
        );
    }
  }
  private queuePublishedFix(task: Task, reason: string) {
    this.store.transaction(() => {
      this.state(task, 'fixing', reason);
      this.store.enqueue(
        task,
        'author',
        'fix',
        'Deliver the original outcome using the published review as evidence. Read its current summary for the diagnosis, group related findings, fix the shared cause, and report the checks for each affected criterion. Explain disputes. Use only published feedback and recorded decisions.',
      );
    });
  }

  recoverLostFixes() {
    for (const task of this.store.tasks()) {
      if (
        task.state === 'needs_input' &&
        task.reason === 'The same findings keep returning; human decision is required' &&
        task.snapshot?.status === 'published' &&
        !this.store.busy(task.id) &&
        (!task.groupId ||
          !['paused', 'archived'].includes(
            this.store.getGroup(task.groupId).daddyState ?? 'active',
          )) &&
        this.scheduleReviewRecovery(task, task.snapshot)
      )
        continue;
      if (
        isTicket(task) ||
        !['queued', 'needs_input'].includes(task.state) ||
        this.store.busy(task.id) ||
        !task.revision
      )
        continue;
      if (task.groupId) {
        const group = this.store.getGroup(task.groupId);
        if (
          group.deletion ||
          group.deletedAt ||
          group.daddyState === 'paused' ||
          group.daddyState === 'archived'
        )
          continue;
      }
      if (
        task.state === 'needs_input' &&
        task.pendingFix?.attempted &&
        !task.pendingFix.confirmUntil &&
        task.pendingAuthorHead &&
        task.revision &&
        task.reason === unconfirmedFix(task.pendingAuthorHead, task.revision.head)
      ) {
        // A previous release stopped on the first stale read. Recheck without sending.
        task.pendingFix.confirmUntil = confirmationDeadline();
        this.state(
          task,
          'awaiting_push',
          `Waiting for the PR to confirm saved fix ${task.pendingAuthorHead}.`,
        );
        continue;
      }
      if (
        task.pendingFix ||
        task.pendingAuthorHead ||
        task.feedback?.status !== 'published' ||
        !sameRevision(task.feedback.revision, task.revision)
      )
        continue;
      const job = this.store
        .jobs(task.id)
        .filter((item) => item.role === 'author')
        .at(-1);
      if (
        job?.kind !== 'fix' ||
        job.status !== 'completed' ||
        job.generation + 1 !== task.generation
      )
        continue;
      const saved = this.store.db
        .prepare(
          `SELECT id,json_extract(data,'$.head') AS head FROM events
         WHERE task_id=? AND run_id=? AND type='author.fixes_saved' ORDER BY id DESC LIMIT 1`,
        )
        .get(task.id, job.id);
      if (typeof saved?.head !== 'string' || !saved.head || saved.head === task.revision.head)
        continue;
      const lost = this.store.db
        .prepare(
          `SELECT 1 FROM events WHERE task_id=? AND id>? AND type='task.state'
         AND json_extract(data,'$.state')='queued' AND json_extract(data,'$.reason')=?
         AND json_extract(data,'$.generation')=? AND json_extract(data,'$.head')=?
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.task_id=? AND e.id>? AND e.type='author.submitted')`,
        )
        .get(
          task.id,
          saved.id,
          noFixChanges,
          task.generation,
          task.revision.head,
          task.id,
          saved.id,
        );
      if (!lost) continue;
      const head = saved.head;
      this.store.transaction(() => {
        task.pendingAuthorHead = head;
        task.pendingFix = { revision: task.revision!, receiptId: Number(saved.id) };
        task.resumeState = 'awaiting_push';
        this.state(
          task,
          'awaiting_push',
          `Recovered saved fix ${head}; checking the PR before submission.`,
        );
        this.store.event(task.id, 'author.fix_recovered', { head }, job.id);
      });
    }
  }

  recoverReviewRoundLimits() {
    for (const task of this.store.tasks()) {
      if (!['needs_input', 'awaiting_push'].includes(task.state) || this.store.busy(task.id))
        continue;
      if (task.groupId) {
        const group = this.store.getGroup(task.groupId);
        if (
          group.deletedAt ||
          group.deletion ||
          group.daddyState === 'paused' ||
          group.daddyState === 'archived'
        )
          continue;
      }
      if (task.state === 'needs_input' && task.reason === oldReviewStartLimit && !task.review) {
        this.state(task, 'queued', 'Review can continue on the saved revision');
        continue;
      }
      if (
        !task.revision ||
        !task.reviewFinished ||
        !task.review ||
        task.snapshot?.status !== 'published' ||
        task.feedback?.status !== 'published' ||
        !task.feedback.comments.length ||
        task.noProgress >= task.policy.maxNoProgress ||
        !sameRevision(task.review.revision, task.revision) ||
        !sameRevision(task.snapshot.revision, task.revision) ||
        !sameRevision(task.feedback.revision, task.revision) ||
        (task.pendingAuthorHead && task.pendingAuthorHead !== task.revision.head)
      )
        continue;
      // A legacy resume may have changed the visible reason without queuing an author.
      const stop = this.store.db
        .prepare(
          `SELECT 1 FROM events stopped
           WHERE stopped.task_id=? AND stopped.type='task.state'
             AND json_extract(stopped.data,'$.reason')=?
             AND json_extract(stopped.data,'$.generation')=?
             AND json_extract(stopped.data,'$.head')=?
             AND NOT EXISTS (
               SELECT 1 FROM events later
               WHERE later.task_id=stopped.task_id AND later.id>stopped.id
                 AND later.type='job.queued'
                 AND json_extract(later.data,'$.kind') IN ('review','fix')
             )
           LIMIT 1`,
        )
        .get(task.id, oldPublishedReviewLimit, task.generation, task.revision.head);
      if (!stop) continue;
      this.queuePublishedFix(task, 'Continuing against the saved published findings');
    }
  }
  private reviewPublicationEvidence(task: Task, snapshot: ReviewSnapshot) {
    return {
      reviewId: task.review!.id,
      fingerprint: draftFingerprint(snapshot),
      markedFingerprint:
        task.ref.provider === 'gitlab'
          ? markedDraftFingerprint(snapshot, task.review!.marker)
          : undefined,
    };
  }
  private verifyDeliveredPublication(task: Task, pr: PullRequest, snapshot: ReviewSnapshot) {
    const expected = task.quotaReviewPublication!;
    const matches =
      snapshot.status === 'published' && task.ref.provider === 'gitlab'
        ? !!expected.markedFingerprint &&
          markedDraftFingerprint(snapshot, task.review!.marker) === expected.markedFingerprint
        : expected.fingerprint === draftFingerprint(snapshot);
    if (
      task.review?.id !== expected.reviewId ||
      !sameOpenTarget(task.pr, pr) ||
      !sameRevision(task.review.revision, pr) ||
      !sameRevision(task.review.revision, snapshot.revision) ||
      !matches ||
      this.broker.hasUnsettledDraftWrites(task, snapshot, {
        publishing: true,
        confirmedContent: true,
      })
    )
      throw new AppError('draft_changed', draftInspectionRequired);
  }
  async publish(id: string, expected?: ExpectedTask) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id);
      assertTaskVersion(task, expected);
      if (
        task.state !== 'awaiting_publication' ||
        (!task.reviewFinished && !task.partialReview) ||
        this.store.busy(id)
      )
        throw new AppError(
          'publication_unavailable',
          'Wait until the reviewer has finished and discussion is idle',
        );
      if (task.publicationRetry && task.publicationRetry.retryAt > Date.now()) return task;
      try {
        if (task.previousPublishedReview || task.reviewedDraft) {
          const pr = await this.broker.readReviewPR(task);
          const verification = await this.resumePublicationMerge(task, pr);
          if (verification) return verification;
          if (!(await this.confirmOpenReviewSources(task, pr))) return task;
        }
        if (task.partialReview) return await this.releaseReviewFindings(task);
        let checkpoint = this.broker.findingCheckpoint(id);
        if (!(await this.confirmCompletedReview(task))) return task;
        if (checkpoint !== this.broker.findingCheckpoint(id)) {
          checkpoint = this.broker.findingCheckpoint(id);
          if (!(await this.confirmCompletedReview(task))) return task;
          this.broker.assertFindingCheckpoint(id, checkpoint);
        }
        const review = this.completedReviewJob(task);
        const publication = await this.broker.publish(
          task,
          task.quotaReviewPublication
            ? async (pr, snapshot) => this.verifyDeliveredPublication(task, pr, snapshot)
            : undefined,
          (handle, comments, missingId) => {
            const ids = review?.reviewFindingIds?.[handle.id];
            if (
              missingId ||
              comments.some(
                (comment) =>
                  (ids && !ids.includes(comment.id)) ||
                  review?.findingVersions?.[comment.id] !== findingVersion(comment),
              )
            )
              throw new AppError(
                'feedback_unconfirmed',
                'Published findings changed. Retry review before publishing.',
              );
          },
          checkpoint,
        );
        return await this.reconcileLocked(id, publication);
      } catch (error) {
        const current = this.store.getTask(id);
        if (
          error instanceof AppError &&
          ['draft_changed', 'stale_revision'].includes(error.code) &&
          current.state === 'awaiting_publication' &&
          this.hasObservedMerge(current)
        ) {
          const routed = await this.resumePublicationMerge(current);
          if (routed) return routed;
          delete current.publicationRetry;
          this.state(
            current,
            'needs_input',
            'GitHub already reported a merge. Verify the merged revision.',
          );
          try {
            await this.broker.reconcilePublicationAfterMerge(current);
          } catch (readError) {
            if (!(readError instanceof AppError)) throw readError;
            // Keep the receipt pending. Merge verification still reads the original review.
          }
          throw error;
        }
        if (
          error instanceof AppError &&
          error.code === 'feedback_unconfirmed' &&
          current.generation === task.generation &&
          current.state === 'awaiting_publication' &&
          current.review?.id === task.review?.id
        ) {
          this.state(current, 'needs_input', error.message);
          return current;
        }
        if (
          error instanceof AppError &&
          error.code === 'stale_revision' &&
          !task.partialReview &&
          task.ref.provider === 'github' &&
          current.generation === task.generation &&
          current.state === 'awaiting_publication'
        )
          return this.reconcileLocked(id);

        if (
          current.generation !== task.generation ||
          current.state !== 'awaiting_publication' ||
          current.review?.id !== task.review?.id ||
          !(
            error instanceof AppError &&
            (error.code === 'diff_unavailable' ||
              (task.ref.provider === 'github' &&
                (error instanceof GitHubRetryError ||
                  /^(provider_(408|500|502|503|504)|provider_unreachable)$/.test(error.code))))
          )
        )
          throw error;
        const delay = Math.min((current.publicationRetry?.delay ?? 7500) * 2, 300000);
        current.publicationRetry = {
          delay,
          retryAt: Math.max(
            Date.now() + delay,
            error instanceof GitHubRetryError ? error.until : 0,
          ),
        };
        this.state(
          current,
          'awaiting_publication',
          error.code === 'diff_unavailable'
            ? 'Waiting for the provider to confirm the diff before continuing publication'
            : 'Waiting to retry GitHub review publication',
        );
        return current;
      }
    });
  }
  private rememberClarification(task: Task, text: string) {
    const answer = text.trim();
    const previous = task.latestClarification;
    const request = task.inputRequest;
    const blocker = this.coordinationBlocker(task);
    const currentQuestion = blocker?.head === task.revision?.head ? blocker : undefined;
    const open = task.openReviewQuestion;
    const question =
      currentQuestion?.question ??
      (open && open.head === task.revision?.head ? redact(open.text) : undefined) ??
      (request?.generation === task.generation && task.state === 'needs_input'
        ? redact(task.reason)
        : undefined);
    const runId = currentQuestion?.runId ?? (question && (open?.runId ?? request?.runId));
    task.latestClarification =
      !open &&
      previous?.text === answer &&
      (!question || (runId === previous.runId && question === previous.question))
        ? previous
        : { text: answer, question, ...(runId ? { runId } : {}) };
    delete task.openReviewQuestion;
    if (task.partialReview) delete task.partialReview.question;
  }
  private queueAnsweredFix(task: Task, text: string, actionId?: string) {
    this.rememberClarification(task, text);
    task.resumeState = 'fixing';
    this.state(task, 'fixing', 'Continuing the fix with the answer from the session');
    this.store.enqueue(task, 'author', 'fix', text, actionId);
  }
  async chat(
    id: string,
    role: 'author' | 'reviewer',
    text: string,
    actionId?: string,
    deferUntilPublished = false,
    ciAnswerRunId?: string,
  ) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id);
      if (ciAnswerRunId && (this.ciFixQuestionRunId(task) !== ciAnswerRunId || this.store.busy(id)))
        throw new AppError('stale_task', 'The CI worker is no longer waiting for this answer.');
      const quotaStop = this.quotaStoppedJob(task);
      if (
        role === 'author' &&
        ((actionId && quotaStop?.kind === 'fix') ||
          deferUntilPublished ||
          task.fixSave ||
          task.pendingFix ||
          task.state === 'awaiting_push')
      ) {
        const key = actionId ?? randomUUID();
        this.store.transaction(() => {
          const pending = (task.deferredWorkerInstructions ??= []);
          if (
            this.store.db
              .prepare('SELECT id FROM messages WHERE id=? AND task_id=?')
              .get('deferred:' + id + ':' + key, id)
          )
            return;
          pending.push({ id: key, text });
          this.store.message(id, role, 'user', text, undefined, 'deferred:' + id + ':' + key);
          this.store.saveTask(task);
        });
        return task;
      }
      if (quotaStop) throw new AppError(quotaExhausted, quotaWaitReason);
      if (task.fixSave || task.pendingFix || task.state === 'awaiting_push')
        throw new AppError(
          'fix_pending',
          `Wait for submission of saved fix ${task.pendingAuthorHead} before starting another turn.`,
        );
      if (task.state === 'paused' || task.state === 'complete')
        throw new AppError(
          'chat_unavailable',
          'Resume or reopen the task before starting another session',
        );
      this.store.transaction(() => {
        this.store.message(id, role, 'user', text);
        if (
          role === 'author' &&
          task.state === 'needs_input' &&
          task.reviewRecovery?.coordination &&
          !task.reviewRecovery.plan &&
          task.reviewRecovery.reviewId === task.review?.id &&
          sameRevision(task.reviewRecovery.revision, task.review?.revision)
        ) {
          this.enqueueArchitect(task, task.reviewRecovery, text, actionId);
          return;
        }
        if (
          role === 'author' &&
          isTicket(task) &&
          task.state === 'needs_input' &&
          task.resumeState === 'implementing' &&
          task.planning &&
          !task.planning.result &&
          task.inputRequest?.generation === task.generation
        ) {
          this.rememberClarification(task, text);
          this.queueImplementation(task, actionId);
          return;
        }
        if (role === 'author' && this.ciFixQuestionRunId(task)) {
          this.queueAnsweredFix(task, text, actionId);
          return;
        }
        if (
          role === 'author' &&
          task.state === 'needs_input' &&
          task.resumeState === 'fixing' &&
          !task.fixingMergeConflict &&
          task.inputRequest?.role === 'author' &&
          task.inputRequest.generation === task.generation &&
          this.hasPublishedFixFeedback(task)
        ) {
          this.queueAnsweredFix(task, text, actionId);
        } else this.store.enqueue(task, role, 'chat', text, actionId);
      });
      return task;
    });
  }
  async deliverWorkerInstruction(id: string) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id),
        next = task.deferredWorkerInstructions?.[0];
      if (
        !next ||
        this.store.busy(id) ||
        task.fixSave ||
        task.pendingFix ||
        task.pr?.state !== 'open' ||
        ![
          'complete',
          'awaiting_merge',
          'awaiting_checks',
          'awaiting_plan_approval',
          'fixing',
        ].includes(task.state) ||
        task.snapshot?.status !== 'published' ||
        !sameRevision(task.snapshot.revision, task.revision)
      )
        return;
      this.store.enqueue(task, 'author', 'chat', next.text, next.id);
    });
  }
  private waitForAgentInput(task: Task, job: Job, result: AgentResult) {
    const pendingQuestion = job.kind === 'chat' && !!this.coordinationBlocker(task)?.question;
    if (
      pendingQuestion &&
      task.state === 'needs_input' &&
      (!result.question?.trim() || result.checkedHead !== task.revision?.head)
    )
      return;
    if (!pendingQuestion || task.state !== 'needs_input') task.resumeState = task.state;
    if (job.role === 'reviewer') task.reviewFinished = false;
    if (
      (job.kind === 'review' || pendingQuestion) &&
      result.question?.trim() &&
      result.checkedHead === task.revision?.head
    )
      task.openReviewQuestion = {
        head: result.checkedHead,
        runId: job.id,
        revision: task.revision,
        text: redact(result.question.trim()),
      };
    this.state(
      task,
      'needs_input',
      result.question || result.summary || 'Agent did not complete its work',
      requestsHumanInput(result) ? job : undefined,
    );
  }

  async recoverFixSave(id: string) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id);
      if (task.state !== 'paused' && !this.store.busy(id)) await this.settleFixSave(task);
    });
  }

  private async settleFixSave(task: Task, savedHead?: string) {
    const save = task.fixSave;
    if (!save || !this.readFixSave) return;
    const job = this.store.jobs(task.id).find((job) => job.id === save.runId);
    const recorded = this.store.db
      .prepare("SELECT data FROM events WHERE task_id=? AND run_id=? AND type='author.fixes_saved'")
      .all(task.id, save.runId)
      .map((event) => JSON.parse(String(event.data)) as { head: string; revision?: Revision });
    let head: string;
    try {
      if (
        job?.kind !== 'fix' ||
        job.generation !== save.generation ||
        task.ref.provider !== save.ref.provider ||
        task.ref.host !== save.ref.host ||
        task.ref.repo !== save.ref.repo ||
        task.ref.number !== save.ref.number ||
        !sameRevision(task.revision, save.revision) ||
        !task.pr ||
        !samePullRequestTarget(save.pr, task.pr)
      )
        throw new Error('The original fix run or target changed.');
      head =
        savedHead ??
        (save.confirmedUnchanged ? save.revision.head : await this.readFixSave(task, save));
    } catch (error) {
      const reason = `Could not confirm local save for run ${save.runId}. The author copy was preserved. ${redact(String(error))}`;
      if (task.reason !== reason) this.state(task, 'needs_input', reason);
      return;
    }

    const previous = task.pendingAuthorHead;
    if (
      recorded.some(
        (value) =>
          value.head !== head || (value.revision && !sameRevision(value.revision, save.revision)),
      ) ||
      (task.pendingFix && !sameRevision(task.pendingFix.revision, save.revision)) ||
      (previous && previous !== head && (task.pendingFix || previous !== save.revision.head))
    ) {
      const conflicting = [
        ...new Set([...recorded.map((value) => value.head), ...(previous ? [previous] : [])]),
      ];
      const reason = `Conflicting evidence for fix run ${save.runId}: saved ${head}, previously recorded ${conflicting.join(', ')}. The recorded commit or starting revision disagrees with the save intent. The author copy and both records were preserved.`;
      if (task.reason !== reason) this.state(task, 'needs_input', reason);
      return;
    }

    if (save.checkpointTarget) {
      const pr = await this.broker.readReviewPR(task);
      if (
        !sameOpenTarget(save.pr, pr) ||
        !sameRevision(pr, save.checkpointTarget) ||
        pr.draft !== false ||
        pr.mergeConflict !== true ||
        !autoMergeEnabled(this.store, task)
      ) {
        this.state(
          task,
          'needs_input',
          `Conflict checkpoint ${head} was preserved. The PR or conflict repair conditions changed.`,
        );
        return;
      }
      await this.applyRepair(
        task,
        pr,
        { kind: 'repair', preparation: 'checkpoint' },
        {
          checkpoint: async () => head,
        },
      );
    } else if (head === save.revision.head && !task.pendingFix) {
      if (!save.confirmedUnchanged) {
        save.confirmedUnchanged = true;
        this.store.saveTask(task);
      }
      const pr = await this.broker.readReviewPR(task);
      if (
        task.reviewLimitResume &&
        !this.matchesReviewLimitRevision(task, pr, task.reviewLimitResume.revision)
      ) {
        this.store.transaction(() => {
          this.recordFixSave(task, save.runId, head, recorded.length > 0);
          task.pendingAuthorHead = undefined;
          this.store.saveTask(task);
        });
        await this.holdMovedReviewLimit(task, pr, this.provider(prRef(task)));
        return;
      }
      if (!sameRevision(pr, save.revision) || !sameOpenTarget(save.pr, pr)) {
        this.state(task, 'needs_input', 'The PR changed after the worker saved no code changes.');
        return;
      }
      this.store.transaction(() => {
        this.recordFixSave(task, save.runId, head, recorded.length > 0);
        task.pendingAuthorHead = undefined;
        if (!this.waitForInvestigatedChecks(task, pr)) {
          this.invalidate(task, pr, false);
          this.state(task, 'queued', noFixChanges);
        }
      });
    } else {
      this.store.transaction(() => this.recordFixSave(task, save.runId, head, recorded.length > 0));
    }
  }

  private waitForInvestigatedChecks(task: Task, pr: PullRequest) {
    if (
      !sameRevision(task.ciRepairRevision, pr) ||
      (task.pendingAuthorHead && task.pendingAuthorHead !== pr.head)
    )
      return false;
    this.state(
      task,
      'awaiting_review_checks',
      'Waiting for CI to pass after the worker investigated',
    );
    return true;
  }

  private recordFixSave(
    task: Task,
    runId: string,
    head: string,
    alreadyRecorded = false,
    feedback?: Pick<FixSave, 'feedbackHead' | 'feedbackFingerprint' | 'feedbackRevision'>,
    resultRunId = runId,
  ) {
    const save = task.fixSave;
    delete task.fixSave;
    task.pendingAuthorHead = head;
    const conflictFeedback = task.fixingMergeConflict ? task.conflictFeedback : undefined;
    const evidence = save ?? feedback;
    const receiptId = alreadyRecorded
      ? legacySavedFixReceipt(this.store, task, task.revision!, head)
      : this.store.event(
          task.id,
          'author.fixes_saved',
          {
            head,
            resultRunId,
            revision: task.revision,
            reviewId: conflictFeedback?.reviewId ?? task.review?.id,
            feedbackRevision: evidence?.feedbackRevision ?? conflictFeedback?.snapshot.revision,
            target: reviewTarget(task),
            branch: (save?.pr ?? task.pr)?.branch,
            targetBranch: (save?.pr ?? task.pr)?.targetBranch,
            conflict: task.fixingMergeConflict,
            feedbackHead: evidence?.feedbackHead,
            feedbackFingerprint: evidence?.feedbackFingerprint,
          },
          runId,
        ).id;
    if (head !== task.revision!.head) {
      task.pendingFix ??= { revision: task.revision!, receiptId };
      task.resumeState = 'awaiting_push';
      this.state(task, 'awaiting_push', 'Author saved the fixes; sending them to the PR');
    } else this.store.saveTask(task);
    if (save && !this.store.messageById(task.id, runId))
      this.store.message(task.id, 'author', 'agent', save.summary, runId, runId);
  }

  private async writeFixSave(
    task: Task,
    job: Job,
    summary: string,
    write: (task: Task, save?: FixSave) => Promise<string>,
    checkpoint?: PullRequest,
    feedback?: Pick<FixSave, 'feedbackHead' | 'feedbackFingerprint' | 'feedbackRevision'>,
  ) {
    if (task.fixSave)
      throw new AppError('fix_save_pending', 'The previous local fix save needs reconciliation');
    const save =
      this.readFixSave && task.pr && task.revision
        ? {
            runId: job.id,
            generation: job.generation,
            revision: task.revision,
            pr: task.pr,
            ref: prRef(task),
            summary,
            checkpointTarget: checkpoint && revisionOf(checkpoint),
            ...feedback,
          }
        : undefined;
    if (save) {
      task.fixSave = save;
      this.store.saveTask(task);
    }
    try {
      return await write(task, save);
    } catch (error) {
      if (error instanceof AppError && error.code === 'fix_before_commit') {
        delete task.fixSave;
        this.store.saveTask(task);
      }
      throw error;
    }
  }

  async completeJob(
    job: Job,
    result: AgentResult,
    saveFix?: (task: Task, save?: FixSave) => Promise<string>,
    fixFeedback?: ReviewSnapshot | null,
  ) {
    return this.lock(job.taskId, async () => {
      const task = this.store.getTask(job.taskId);
      if (
        task.generation !== job.generation ||
        task.state === 'paused' ||
        codexQuotaFailure(this.store.job(job.id) ?? job)
      ) {
        this.store.event(task.id, 'job.stale_result', { generation: job.generation }, job.id);
        return;
      }
      if (job.kind === 'fix' && task.fixSave) {
        await this.settleFixSave(task);
        return;
      }
      const saved =
        job.deferredResult &&
        job.kind === 'fix' &&
        this.store.db
          .prepare(
            `SELECT 1 FROM events WHERE task_id=? AND type='author.fixes_saved'
             AND coalesce(json_extract(data,'$.resultRunId'), run_id)=?`,
          )
          .get(task.id, job.deferredResultRunId ?? job.id);
      const conflictDelivery = job.kind === 'fix' && task.fixingMergeConflict;
      const ciDelivery =
        job.kind === 'fix' &&
        !conflictDelivery &&
        !!task.ciRepairRevision &&
        !isTicket(task) &&
        task.ref.provider !== 'demo';
      let ciDeliveryPR: PullRequest | undefined;
      if (ciDelivery && !saved && !task.pendingFix) {
        const pr = await this.broker.readReviewPR(task);
        if (pr.state === 'merged') {
          this.state(
            task,
            'needs_input',
            'GitHub already reported a merge. Verify the merged revision.',
          );
          return;
        }
        const compatible = job.quotaStoppedAt
          ? this.quotaTargetMatches(task, job, pr)
          : sameOpenTarget(task.pr, pr) &&
            (sameRevision(task.ciRepairRevision, pr) ||
              (!task.reviewLimitResume && (await this.fixCanContinueOnAdvancedBase(task, pr))));
        if (!sameRevision(task.ciRepairRevision, task.revision) || !compatible) {
          if (task.reviewLimitResume) {
            await this.holdMovedReviewLimit(task, pr, this.provider(prRef(task)));
            return;
          }
          throw new AppError(
            'stale_revision',
            'The PR changed during the CI fix. Check the current revision.',
          );
        }
        ciDeliveryPR = pr;
      }
      if (!saved && job.quotaReview && job.kind === 'fix' && !conflictDelivery)
        await this.checkQuotaReview(task, job, await this.broker.readReviewPR(task));
      if (
        !saved &&
        !ciDelivery &&
        job.kind === 'fix' &&
        !isTicket(task) &&
        task.ref.provider !== 'demo' &&
        (conflictDelivery ||
          (!job.quotaReview &&
            ((job.deferredResult && result.status !== 'incomplete') ||
              (fixFeedback && saveFix && result.status === 'completed'))))
      )
        await this.checkFixDelivery(task, job, fixFeedback);
      if (
        !saved &&
        saveFix &&
        job.kind === 'fix' &&
        result.status === 'completed' &&
        task.revision &&
        result.checkedHead === task.revision.head &&
        !result.disputedCommentIds?.length
      ) {
        const feedback = fixFeedback === undefined ? task.feedback : fixFeedback;
        if (
          job.quotaReview &&
          feedback?.status === 'published' &&
          sameRevision(
            feedback.revision,
            job.quotaReview.publicationRevision ?? job.quotaReview.revision,
          ) &&
          feedbackFingerprint(feedback) === job.quotaReview.fingerprint
        )
          task.feedback = feedback;
        const feedbackEvidence = {
          feedbackHead: feedback?.status === 'published' ? feedback.revision.head : null,
          feedbackRevision:
            feedback?.status === 'published' &&
            !sameRevision(feedback.revision, task.revision) &&
            (sameRevision(feedback.revision, task.review?.revision) ||
              sameRevision(feedback.revision, task.conflictFeedback?.snapshot.revision))
              ? feedback.revision
              : undefined,
          feedbackFingerprint:
            feedback?.status === 'published' ? feedbackFingerprint(feedback) : undefined,
        };
        if (!task.pendingFix) {
          const head = await this.writeFixSave(
            task,
            job,
            result.summary,
            saveFix,
            undefined,
            feedbackEvidence,
          );
          if (task.fixSave) {
            await this.settleFixSave(task, head);
            if (task.fixSave || head === result.checkedHead) return;
          } else {
            this.store.transaction(() => {
              this.recordFixSave(
                task,
                job.id,
                head,
                false,
                feedbackEvidence,
                job.deferredResultRunId,
              );
              // Keep the report with the saved commit even if the PR read fails.
              this.store.message(task.id, job.role, 'agent', result.summary, job.id, job.id);
            });
          }
        }
      }
      if (isTicket(task)) {
        if (
          job.kind === 'plan' &&
          (task.state !== 'implementing' ||
            !task.planning ||
            task.planning.activeRunId !== (job.firstAttemptId ?? job.id) ||
            !!task.planning.result)
        )
          return;
        this.store.transaction(() => {
          this.store.message(task.id, job.role, 'agent', result.summary, job.id, job.id);
          const reportReview = job.kind === 'review';
          if (
            reportReview &&
            (!sameRevision(task.workerReport?.revision, task.revision) ||
              result.checkedHead !== task.revision?.head)
          ) {
            task.resumeState = 'reviewing';
            this.state(
              task,
              'needs_input',
              'The review used a different worker report or revision',
            );
          } else if (result.status !== 'completed' || result.checkedHead !== task.revision?.head) {
            task.resumeState = task.state;
            this.state(
              task,
              'needs_input',
              result.question || result.summary || 'The ticket turn was incomplete',
              requestsHumanInput(result) && result.checkedHead === task.revision?.head
                ? job
                : undefined,
            );
          } else if (reportReview) {
            task.resumeState = undefined;
            task.reviewFinished = true;
            this.state(task, 'complete', 'daddy verified the worker report');
          } else if (job.kind === 'plan') {
            if (!task.planning) return;
            if (!result.summary.trim()) {
              task.resumeState = 'implementing';
              this.state(task, 'needs_input', 'The planning step returned an empty plan.');
              return;
            }
            task.planning.result = {
              text: result.summary,
              runId: job.id,
              revision: { ...task.revision! },
            };
            this.store.event(task.id, 'task.plan_validated', { head: result.checkedHead }, job.id);
            this.queueImplementation(task, undefined, task.planning.instruction);
          } else if (job.kind === 'implement') {
            const head = task.pendingAuthorHead;
            const base = task.ticketRepository?.baseHead ?? task.revision?.base;
            // A resumed run can start on a saved commit that still needs submission.
            if (head && head !== base) {
              task.revision = { ...task.revision!, head };
              task.resumeState = 'ready_for_review';
              this.store.event(task.id, 'author.implementation_saved', { head }, job.id);
              this.state(
                task,
                'ready_for_review',
                'Implementation saved locally. Submit it to a native PR for the shared reviewer.',
              );
            } else {
              task.pendingAuthorHead = undefined;
              task.workerReport = { runId: job.id, revision: task.revision! };
              task.reviewerThreadId = undefined;
              task.summary = result.summary;
              this.queueReportReview(task);
            }
          } else {
            const pendingSubmission = !!this.store.db
              .prepare('SELECT 1 FROM operations WHERE id=?')
              .get('ticket-submit:' + task.id);
            this.state(
              task,
              pendingSubmission
                ? 'needs_input'
                : task.pendingAuthorHead
                  ? 'ready_for_review'
                  : 'discussing',
              pendingSubmission
                ? 'Submit again to reconcile the existing PR creation before changing implementation.'
                : task.pendingAuthorHead
                  ? 'Saved implementation is ready to submit for review.'
                  : 'Continue the conversation, or start implementation when the requirements are clear.',
            );
          }
        });
        return;
      }
      const pr =
        (task.pendingFix ? undefined : ciDeliveryPR) ?? (await this.broker.readReviewPR(task));
      if (job.quotaStoppedAt && !task.pendingFix && !this.quotaTargetMatches(task, job, pr))
        throw new AppError('stale_revision', quotaReviewChanged);
      if (
        (job.kind === 'review' || (job.kind === 'fix' && task.ciRepairRevision)) &&
        pr.state === 'open' &&
        this.hasObservedMerge(task)
      ) {
        this.state(
          task,
          'needs_input',
          'GitHub already reported a merge. Verify the merged revision.',
        );
        return;
      }
      if (job.kind === 'plan') {
        return this.finishReviewRecovery(task, job, result, pr);
      }
      if (job.kind === 'fix' && task.pendingFix) {
        if (!this.store.messageById(task.id, job.id))
          this.store.message(task.id, job.role, 'agent', result.summary, job.id, job.id);
        if (await this.checkSavedFix(task, pr)) {
          task.resumeState = 'awaiting_push';
          this.state(task, 'awaiting_push', 'Author saved the fixes; sending them to the PR');
        }
        return;
      }
      if (job.kind === 'verify_merge') {
        this.excludeChangedHistoricalFeedback(task, pr);
        const sameMerge =
          !(await this.conflictingObservedMerge(task, pr)) &&
          pr.state === 'merged' &&
          sameReviewTarget(task.pr, pr) &&
          sameRevision(task.revision, pr) &&
          pr.mergeCommit === task.pr?.mergeCommit &&
          result.checkedHead === pr.head;
        const publication =
          sameMerge &&
          (this.heldMergeReviewId(task) || task.previousPublishedReview) &&
          result.status === 'completed'
            ? await this.readMergePublications(task, pr)
            : undefined;
        if (publication) {
          const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
          if (!this.currentReviewStart(task) || group?.generation !== job.groupGeneration) return;
        }
        this.store.message(task.id, job.role, 'agent', result.summary, job.id, job.id);
        if (!sameMerge) {
          this.state(task, 'needs_input', 'The merged revision changed during verification');
        } else if (result.status !== 'completed') {
          this.state(
            task,
            'needs_input',
            result.question || result.summary,
            requestsHumanInput(result) ? job : undefined,
          );
        } else if (
          (publication?.snapshot &&
            !isDeepStrictEqual(task.snapshot, JSON.parse(JSON.stringify(publication.snapshot)))) ||
          (publication?.previous &&
            !isDeepStrictEqual(task.feedback, JSON.parse(JSON.stringify(publication.previous)))) ||
          (publication &&
            !isDeepStrictEqual(
              task.earlierPublishedFeedback ?? [],
              JSON.parse(JSON.stringify(publication.earlier)),
            ))
        ) {
          this.state(
            task,
            'needs_input',
            'The published review changed during verification. Retry with the current findings.',
          );
        } else {
          let evidence: ReviewSnapshot[] | undefined;
          try {
            evidence = await this.currentFindingEvidence(task, job, true);
          } catch (error) {
            if (
              !(error instanceof AppError) ||
              !['published_review_unavailable', 'feedback_unconfirmed'].includes(error.code)
            )
              throw error;
            this.state(task, 'needs_input', error.message);
            return;
          }
          const verified = new Set(result.verifiedCommentIds);
          if (
            !result.disputedCommentIds?.length &&
            evidence &&
            this.holdUnverifiedFindings(task, job, verified, evidence)
          )
            return;
          if (
            result.disputedCommentIds?.length ||
            !evidence ||
            this.hasUnverifiedDraftSources(task, verified) ||
            (task.earlierPublishedFeedback ?? []).some((feedback) =>
              this.hasUnverifiedDraftSources(task, verified, feedback),
            ) ||
            (task.snapshot?.status === 'published' &&
              this.hasUnverifiedDraftSources(task, verified, task.snapshot))
          ) {
            this.state(
              task,
              'needs_input',
              'Reviewer has not verified all previously published findings',
            );
            return;
          }
          task.summary = result.summary;
          const verifiedPR = publication?.pr ?? pr;
          task.pr = verifiedPR;
          task.verifiedMerge = {
            ...revisionOf(verifiedPR),
            mergeCommit: verifiedPR.mergeCommit,
            publishedFindingReviews: job.publishedFindingReviews,
            reviewFindingIds: job.reviewFindingIds,
            findingVersions: job.findingVersions,
            mergeFindingVersions: job.mergeFindingVersions,
          };
          await this.finish(task);
        }
        return;
      }
      if (job.kind === 'review' && pr.state === 'open' && !sameOpenTarget(task.pr, pr)) {
        this.state(task, 'needs_input', 'The PR target changed during the review');
        return;
      }
      if (job.kind === 'review' && (await this.stageReviewFindings(task, job, result, pr))) {
        this.store.message(task.id, job.role, 'agent', result.summary, job.id, job.id);
        return;
      }
      if (job.kind !== 'fix' && !sameRevision(task.revision, pr)) {
        if (
          job.kind === 'review' &&
          task.ref.provider === 'github' &&
          task.review &&
          pr.state === 'open'
        ) {
          await this.changeReviewRevision(task, pr);
          return;
        }
        this.invalidate(task, pr);
        this.state(
          task,
          'needs_input',
          'PR changed while the agent was working; its result did not advance the workflow',
        );
        return;
      }
      if (job.kind === 'chat' && job.deferredResult && pr.state === 'open') {
        const snapshot =
          result.status === 'completed' && job.role === 'reviewer' && task.review
            ? await this.broker.readObservedReview(task, task.review)
            : undefined;
        this.store.transaction(() => {
          this.store.event(
            task.id,
            'chat.deferred_delivered',
            redactEvent({ generation: job.generation, result }),
            job.id,
          );
          this.store.message(task.id, job.role, 'agent', result.summary, job.id, job.id);
          if (job.actionId && task.deferredWorkerInstructions)
            task.deferredWorkerInstructions = task.deferredWorkerInstructions.filter(
              (entry) => entry.id !== job.actionId,
            );
          if (result.status !== 'completed') {
            this.waitForAgentInput(task, job, result);
          } else {
            if (snapshot) {
              task.snapshot = snapshot;
              task.summary = result.summary;
            }
            this.store.saveTask(task);
          }
        });
        return;
      }
      if (!this.store.messageById(task.id, job.id))
        this.store.message(task.id, job.role, 'agent', result.summary, job.id, job.id);
      if (pr.state !== 'open') {
        this.state(
          task,
          'needs_input',
          `PR is ${pr.state}; the agent result did not advance the task`,
        );
        return;
      }
      if (
        job.kind === 'fix' &&
        saveFix &&
        (await this.handOffIncompleteFix(task, result, pr, job, saveFix, fixFeedback))
      )
        return;
      if (
        job.kind === 'chat' &&
        job.actionId &&
        sameRevision(task.revision, pr) &&
        task.deferredWorkerInstructions
      )
        task.deferredWorkerInstructions = task.deferredWorkerInstructions.filter(
          (entry) => entry.id !== job.actionId,
        );
      if (result.status !== 'completed') {
        this.store.transaction(() => {
          if (job.deferredResult && (job.kind === 'fix' || job.kind === 'review'))
            this.store.event(
              task.id,
              'job.deferred_delivered',
              redactEvent({ generation: job.generation, result }),
              job.id,
            );
          this.waitForAgentInput(task, job, result);
        });
        return;
      }
      if (job.kind === 'review') {
        if (result.checkedHead !== task.revision?.head) {
          this.state(task, 'needs_input', 'Reviewer reported a different revision');
          return;
        }
        if (job.reconcileDraftReads) {
          const reconciled = await this.broker.reconcileDraftReads(job).catch((error: unknown) => {
            if (!(error instanceof AppError) || error instanceof GitHubRetryError) throw error;
            if (error.code !== 'draft_changed' && error.code !== 'feedback_unconfirmed')
              throw error;
            return false;
          });
          if (!reconciled) {
            task.resumeState = 'reviewing';
            this.state(task, 'needs_input', draftInspectionRequired);
            return;
          }
        }
        if (!(await this.confirmOpenReviewSources(task, pr))) return;
        const tracked = this.broker.hasReviewObservation(task, task.review!);
        const readSnapshot = () =>
          (tracked
            ? this.broker.readAttachedReview(task, task.review!, task.snapshot)
            : this.broker.readCurrentReview(task)
          ).catch((error: unknown) => {
            if (!(error instanceof AppError) || error.code !== 'feedback_unconfirmed') throw error;
            this.state(task, 'needs_input', error.message);
            return undefined;
          });
        let snapshot = await readSnapshot();
        if (!snapshot) return;
        const observed = this.broker.findingCheckpoint(task.id);
        const verifyDraft = (snapshot: ReviewSnapshot) => {
          const observedWrites = this.draftWriteJournal(task, snapshot, true);
          if (!observedWrites) throw new AppError('draft_changed', draftInspectionRequired);
          const validateDraft =
            observedWrites.length > 0 ||
            job.quotaReview ||
            (job.deferredResult && task.ref.provider !== 'demo');
          if (
            validateDraft &&
            (!(job.quotaReview
              ? this.quotaTargetMatches(task, job, pr)
              : sameRevision(task.revision, pr) && sameOpenTarget(task.pr, pr)) ||
              !sameRevision(task.review?.revision, snapshot.revision) ||
              (job.nativeReviewMarker && job.nativeReviewMarker !== task.review?.marker) ||
              (job.quotaReview &&
                (task.review?.id !== job.quotaReview.id ||
                  !sameRevision(job.quotaReview.revision, snapshot.revision))) ||
              ((task.review?.authorId || !job.quotaReview) &&
                (((!tracked || !this.broker.matchesCheckedDraft(task, job, snapshot)) &&
                  !this.matchesLatestDraftWrites(task, snapshot)) ||
                  this.broker.hasUnsettledDraftWrites(task, snapshot, { confirmedContent: true }))))
          )
            throw new AppError(
              'stale_revision',
              job.quotaReview
                ? quotaReviewChanged
                : 'The PR or review changed before review delivery.',
            );
          return validateDraft;
        };
        const verified = new Set(result.verifiedCommentIds ?? []);
        const evidence = await this.currentFindingEvidence(task, job, true).catch(
          (error: unknown) => {
            if (!(error instanceof AppError) || error.code !== 'feedback_unconfirmed') throw error;
            this.state(
              task,
              'needs_input',
              `Could not verify previously published findings. ${error.message}`,
            );
            return null;
          },
        );
        if (evidence === null) return;
        const checkpoint = this.broker.findingCheckpoint(task.id);
        if (evidence && checkpoint !== observed) {
          snapshot = await readSnapshot();
          if (!snapshot) return;
          if (checkpoint !== this.broker.findingCheckpoint(task.id)) {
            this.state(
              task,
              'needs_input',
              'Published findings changed. Retry review before publishing.',
            );
            return;
          }
        }
        const validateDraft = verifyDraft(snapshot);
        if (!evidence) {
          this.state(
            task,
            'needs_input',
            'Reviewer has not verified all previously published findings',
          );
          return;
        }
        this.broker.assertOpenReview(task);
        const lesson = await attestReviewLesson(this.store, task, job, snapshot);
        this.broker.assertOpenReview(task);
        if (checkpoint !== this.broker.findingCheckpoint(task.id)) {
          this.state(
            task,
            'needs_input',
            'Published findings changed. Retry review before publishing.',
          );
          return;
        }
        if (tracked && !this.broker.matchesCheckedDraft(task, job, snapshot)) {
          task.snapshot = snapshot;
          task.resumeState = 'reviewing';
          this.state(task, 'needs_input', draftInspectionRequired);
          return;
        }
        if (!snapshot.comments.length && this.holdUnverifiedFindings(task, job, verified, evidence))
          return;
        task.summary = result.summary;
        task.snapshot = snapshot;
        if (snapshot.status !== 'draft') {
          this.state(
            task,
            'needs_input',
            'Review was published, removed or changed before the reviewer completed; inspect it before releasing feedback',
          );
          return;
        }
        if (task.draftRecheck) {
          if (!this.draftRechecked(task, job.deferredResultRunId ?? job.id, snapshot)) {
            if (!task.draftRecheck.retried) {
              this.store.transaction(() => {
                task.draftRecheck!.retried = true;
                this.queueNativeReview(
                  task,
                  pr,
                  'Rechecking the existing draft on the updated target branch',
                  {
                    input: 'Finish rechecking the carried draft before publication.',
                  },
                );
              });
            } else {
              this.state(
                task,
                'needs_input',
                'Reviewer could not verify the carried draft on the updated target branch',
              );
            }
            return;
          }
          task.draftRecheck = undefined;
        }
        task.reviewLessonProof = lesson;
        task.reviewFinished = true;
        if (tracked) task.reviewedDraft = snapshot;
        task.quotaReviewPublication = validateDraft
          ? this.reviewPublicationEvidence(task, snapshot)
          : undefined;
        task.completedReview = {
          runId: job.id,
          reviewId: task.review!.id,
          revision: task.revision!,
        };
        const checked = this.findingVersions(evidence);
        delete task.openReviewQuestion;
        for (const id of verified) {
          const comment = [
            task.sourcePublishedFeedback ?? task.feedback,
            ...(task.earlierPublishedFeedback ?? []),
            snapshot,
          ]
            .flatMap((source) => source?.comments ?? [])
            .find((item) => item.id === id);
          this.store.decision(task, {
            commentId: id,
            commentVersion: checked[id],
            outcome: 'verified',
            reason: `Verified by the independent reviewer in round ${task.round}`,
            ...(comment && { commentDigest: reviewFindingDigest(comment) }),
          });
        }
        this.state(
          task,
          'awaiting_publication',
          `${snapshot.comments.length} draft comment(s) ready for discussion and publication`,
        );
      } else if (job.kind === 'fix') {
        if (result.checkedHead !== task.revision?.head) {
          this.state(
            task,
            'needs_input',
            'Author reported work against a different starting revision',
          );
          return;
        }
        if (result.disputedCommentIds?.length) {
          task.resumeState = 'fixing';
          this.state(
            task,
            'needs_input',
            disputedFindings,
            job,
            task.groupId && this.store.getGroup(task.groupId).orchestrated ? 'daddy' : undefined,
          );
          return;
        }
        if (this.waitForInvestigatedChecks(task, pr)) return;
        if (
          sameRevision(pr, task.revision) &&
          task.pendingAuthorHead &&
          task.pendingAuthorHead !== task.revision?.head
        )
          this.state(task, 'awaiting_push', 'Author saved the fixes; sending them to the PR');
        else {
          const changed = !sameRevision(pr, task.revision);
          task.pendingAuthorHead = undefined;
          this.invalidate(task, pr, false);
          this.state(
            task,
            'queued',
            changed ? 'Author pushed changes; independent verification is next' : noFixChanges,
          );
        }
      } else {
        if (job.role === 'reviewer' && task.review) {
          const observed = await this.readReviewForReconciliation(task);
          if (!observed) return;
          assertReviewNotDismissed(observed);
          task.snapshot = observed;
          task.summary = result.summary;
        }
        this.store.saveTask(task);
      }
    });
  }
  async action(
    id: string,
    action:
      | 'pause'
      | 'resume'
      | 'approve-plan'
      | 'waive-checks'
      | 'reopen'
      | 'verify-merge'
      | 'resume-review-limit',
    reason = '',
    expected?: ExpectedTask & { fixChecks?: ConflictChecks },
    check?: () => void,
    onCommit?: () => void,
  ) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id);
      if (task.groupId) {
        const group = this.store.getGroup(task.groupId);
        if (group.deletedAt || group.deletion)
          throw new AppError('session_deleting', 'This session is being deleted');
      }
      assertTaskVersion(task, expected);
      check?.();
      if (task.fixSave && action === 'reopen')
        throw new AppError(
          'fix_save_pending',
          'Resolve the pending local fix save before reopening.',
        );
      if (action === 'verify-merge') {
        this.assertMergeVerificationIdle(task);
        const provider = this.provider(prRef(task));
        const request =
          task.draftStart ||
          task.reviewAdmission ||
          this.attachedMergeReview(task) ||
          this.resumingMergeVerification(task)
            ? 'verify'
            : undefined;
        const pr = await this.readReviewRoutingPR(task, provider, request);
        check?.();
        if (!pr) return this.store.getTask(task.id);
        if (
          (task.draftStart?.target || task.reviewAdmission) &&
          !samePullRequestTarget(task.pr, pr)
        )
          throw new AppError('draft_changed', draftInspectionRequired);
        if (await this.reviewRoutingConflict(task, pr, request)) return this.store.getTask(task.id);
        if (
          task.pendingFix &&
          pr.state === 'merged' &&
          task.pendingAuthorHead === pr.head &&
          samePullRequestTarget(task.pr, pr)
        )
          return this.queueMergeVerification(task, pr, false, undefined, request);
        if (pr.state !== 'merged' || !samePullRequestTarget(task.pr, pr))
          throw new AppError(
            'merge_unconfirmed',
            'The provider must confirm the merge of this task head',
          );
        check?.();
        return this.queueMergeVerification(task, pr, false, undefined, request);
      }
      if (action === 'pause') {
        const quota =
          this.quotaStoppedJob(task) ??
          this.store
            .activeJobs(id)
            .find((job) => job.generation === task.generation && job.quotaStoppedAt);
        const quotaResumeState = task.resumeState;
        const keepResourceReview =
          task.resourcePause?.reviewJobId &&
          task.resumeState === 'reviewing' &&
          (task.state === 'paused' || this.reviewWaitingForResources(task));
        this.preserveReviewQuestion(task);
        if (
          !keepResourceReview &&
          (task.mergeVerificationRequest?.kind !== 'resume' ||
            !['queued', 'paused'].includes(task.state))
        )
          task.resumeState =
            task.state === 'needs_input' && canResumeInterruptedReviewWait(this.store, task)
              ? 'awaiting_review_checks'
              : task.state;
        const request =
          task.state === 'needs_input' && task.inputRequest?.generation === task.generation
            ? { ...task.inputRequest, pausedQuestion: task.reason }
            : undefined;
        this.store.transaction(() => {
          if (task.reviewAfterChecks?.quotaStoppedAt)
            task.reviewAfterChecks.useCurrentInstructions = true;
          if (quota)
            task.quotaPause = {
              state: task.state,
              reason: task.reason,
              resumeState: codexQuotaFailure(quota) ? quotaResumeState : task.resumeState,
              jobId: quota.id,
            };
          task.generation++;
          this.store.cancelJobs(id);
          this.state(
            task,
            'paused',
            reason || 'Paused by the user',
            undefined,
            undefined,
            request && { ...request, generation: task.generation },
          );
        });
        this.onCancel(id);
      } else if (
        action === 'resume-review-limit' ||
        (action === 'resume' && !task.groupId && task.reason === reviewLimitReason)
      ) {
        const revision = expected?.revision ?? (action === 'resume' ? task.revision : undefined);
        if (!revision)
          throw new AppError(
            'stale_task',
            'The task changed. Refresh it before confirming this action.',
          );
        if (
          (action === 'resume-review-limit' &&
            (!task.groupId || this.store.getGroup(task.groupId).daddyState !== 'active')) ||
          !canResumeAfterReviewLimit(task) ||
          task.resumeState !== 'queued'
        )
          throw new AppError(
            'review_limit_held',
            'This task is not ready to resume after reaching its review round limit',
          );
        if (this.store.busy(id))
          throw new AppError('task_busy', 'Wait for the active session to finish');
        if (!isTicket(task)) {
          const ref = prRef(task);
          const provider = this.provider(ref);
          const groupId = task.groupId;
          const generation = groupId ? this.store.getGroup(groupId).generation : undefined;
          const recheck = () => {
            assertTaskVersion(this.store.getTask(id), expected);
            check?.();
            if (!groupId) return;
            const group = this.store.getGroup(groupId);
            if (
              group.daddyState !== 'active' ||
              group.generation !== generation ||
              group.deletion ||
              group.deletedAt
            )
              throw new AppError('stale_task', 'The session changed while resuming the review.');
          };
          const pr = await this.broker.readReviewPR(task, provider);
          recheck();
          if (!this.matchesReviewLimitRevision(task, pr, revision)) {
            await this.holdMovedReviewLimit(task, pr, provider, recheck);
            throw new AppError(
              'stale_task',
              'The task changed. Refresh it before confirming this action.',
            );
          }
          const restored =
            action === 'resume-review-limit' && cancelledReviewPlan(this.store, task);
          if (restored) {
            const native = await provider.getReview(ref, restored.review);
            recheck();
            if (
              native.status === 'published' &&
              sameRevision(native.revision, restored.revision) &&
              feedbackFingerprint(native) === restored.reviewRecovery.fingerprint
            ) {
              const applicable = await this.fixCanContinueOnAdvancedBase(restored, pr);
              recheck();
              if (applicable) {
                this.store.transaction(() => {
                  // The architect reads the published comparison. Admission still uses the owner's revision.
                  restored.reviewLimitResume = { revision, previousRound: task.round };
                  this.store.event(id, 'review.architect_resumed', {
                    cancelledRun: restored.reviewRecovery.runId,
                    reviewId: restored.review.id,
                  });
                  this.enqueueArchitect(restored, restored.reviewRecovery);
                  onCommit?.();
                });
                return restored;
              }
            }
          }
        }
        this.store.transaction(() => {
          if (!isTicket(task)) task.reviewLimitResume = { revision, previousRound: task.round };
          this.state(task, 'queued', resumedProviderState);
          this.store.event(id, 'human.resume', { reason });
          onCommit?.();
        });
        return task;
      } else if (action === 'resume') {
        const checks = expected?.fixChecks;
        if (checks && !this.matchesStoppedConflict(task, checks.runId))
          throw new AppError(
            'stale_task',
            'Read the current interrupted conflict before sending checks.',
          );
        if (task.reason === reviewLimitReason)
          throw new AppError(
            'review_limit_held',
            'Confirm the next review round on the current revision',
          );
        if (task.reviewLimitResume && task.reason === draftInspectionRequired) {
          const provider = this.provider(prRef(task));
          return this.holdMovedReviewLimit(
            task,
            await this.broker.readReviewPR(task, provider),
            provider,
          );
        }
        if (task.state !== 'paused' && task.state !== 'needs_input')
          throw new AppError('cannot_resume', 'This task is not paused or waiting for input');
        if (this.store.busy(id))
          throw new AppError('task_busy', 'Wait for the active session to finish');
        this.preserveReviewQuestion(task);
        if (task.state === 'paused' && task.inputRequest?.pausedQuestion !== undefined) {
          const { pausedQuestion, ...request } = task.inputRequest;
          this.store.transaction(() =>
            this.state(task, 'needs_input', pausedQuestion, undefined, undefined, request),
          );
          return task;
        }
        if (
          task.state === 'needs_input' &&
          task.inputRequest &&
          task.reviewAfterChecks &&
          task.feedbackRecheck &&
          !reason?.trim()
        )
          return task;
        if (this.ciFixQuestionRunId(task))
          throw new AppError(
            'fix_clarification_required',
            'Send the answer to the CI worker before resuming.',
          );
        if (this.quotaStoppedJob(task)) return task;
        if (task.state === 'paused' && task.quotaPause) {
          const paused = task.quotaPause;
          const job = this.store.job(paused.jobId);
          this.store.transaction(() => {
            delete task.quotaPause;
            task.resumeState = paused.resumeState;
            if (job?.taskId === id && codexQuotaFailure(job)) {
              task.quotaResumeRunId = job.id;
              task.quotaResumeWithCurrentInstructions = true;
            } else if (job?.taskId === id && job.status === 'cancelled' && job.quotaStoppedAt)
              this.store.saveJob({
                ...job,
                id: randomUUID(),
                firstAttemptId: job.firstAttemptId ?? job.id,
                generation: task.generation,
                profile: this.store.jobProfile(task, job.role, job.kind),
                instructions: effectiveInstructions(
                  task.groupId ? this.store.getGroup(task.groupId).instructions : undefined,
                  job.role === 'author' ? 'worker' : 'daddy',
                ),
                groupGeneration: task.groupId
                  ? this.store.getGroup(task.groupId).generation
                  : undefined,
                status: 'queued',
                startedAt: undefined,
                finishedAt: undefined,
              });
            this.state(task, paused.state, paused.reason);
          });
          return task;
        }
        if (
          task.state === 'needs_input' &&
          task.openReviewQuestion?.runId &&
          this.coordinationBlocker(task)?.runId === task.openReviewQuestion.runId
        ) {
          this.store.saveTask(task);
          return task;
        }
        const resourcePaused = this.reviewWaitingForResources(task);
        const resumingReview = task.state === 'paused' || resourcePaused;
        const interruptedMerge =
          task.state === 'needs_input' && task.resumeState === 'reviewing' && !task.inputRequest;
        if (this.resumingMergeVerification(task) && (resumingReview || interruptedMerge))
          return this.resumeMergeVerification(task);
        if (task.mergeVerificationRequest && task.state === 'paused') {
          this.state(task, 'queued', 'Waiting for GitHub PR metadata before checking the merge');
          return task;
        }
        if (task.reviewAdmission && resumingReview) {
          this.store.transaction(() => {
            delete task.resourcePause;
            this.state(task, 'queued', 'Checking the original GitHub review draft');
            this.store.event(id, 'human.resume', { reason });
          });
          return task;
        }
        if (resumingReview && task.resumeState === 'reviewing' && task.review) {
          const handle = task.review;
          const stoppedReview = task.resourcePause?.reviewJobId;
          const previous = this.store.jobs(id).findLast((job) => {
            const checked = job.checkedDraft;
            const reviewedPR = job.reconcileDraftReads ?? job.admittedPR;
            return (
              job.kind === 'review' &&
              job.status === 'cancelled' &&
              job.generation < task.generation &&
              (stoppedReview ? job.id === stoppedReview : job.generation === task.generation - 1) &&
              job.deferredResult?.status === 'completed' &&
              job.deferredResult.checkedHead === task.revision?.head &&
              checked?.reviewId === handle.id &&
              checked.marker === handle.marker &&
              checked.authorId === handle.authorId &&
              job.nativeReviewMarker === handle.marker &&
              sameRevision(checked.revision, handle.revision) &&
              sameRevision(reviewedPR ?? checked.revision, task.revision) &&
              (!reviewedPR || sameReviewTarget(task.pr, reviewedPR))
            );
          });
          if (previous) {
            this.store.transaction(() => {
              const retry = this.store.enqueue(task, previous.role, previous.kind, previous.input);
              this.store.saveJob({
                ...previous,
                ...retry,
                error: undefined,
                errorCode: undefined,
                finishedAt: undefined,
                notBefore: undefined,
                startedAt: undefined,
                threadId: undefined,
                turnId: undefined,
              });
              delete task.resourcePause;
              this.state(task, 'reviewing', 'Checking the saved reviewer report');
              this.store.event(id, 'human.resume', { reason });
            });
            return task;
          }
        }
        if (task.draftStart && !task.review) {
          this.state(task, 'queued', 'Waiting to retry the GitHub review draft');
          return task;
        }
        if (!isTicket(task) && task.pendingFix && task.pendingAuthorHead) {
          if (await this.checkSavedFix(task, await this.broker.readReviewPR(task), true)) {
            task.pendingFix.attempted = false;
            this.state(task, 'awaiting_push', 'Resuming submission of the saved fix');
          }
          return task;
        }
        if (isTicket(task)) {
          if (task.workerReport && ['queued', 'reviewing'].includes(task.resumeState ?? '')) {
            this.store.transaction(() => this.queueReportReview(task));
            return task;
          }
          if (task.resumeState === 'implementing')
            this.store.transaction(() =>
              this.queueImplementation(task, undefined, task.planning?.instruction),
            );
          else
            this.state(
              task,
              task.pendingAuthorHead ? 'ready_for_review' : 'discussing',
              'Resumed ticket work; existing changes were preserved',
            );
          return task;
        }
        if (
          task.state === 'needs_input' &&
          task.reason === draftInspectionRequired &&
          task.reviewFinished &&
          task.snapshot?.status === 'published'
        )
          return task;
        if (
          task.reviewRecovery &&
          !task.reviewRecovery.plan &&
          task.reviewRecovery.reviewId === task.review?.id &&
          sameRevision(task.reviewRecovery.revision, task.review?.revision)
        ) {
          this.store.transaction(() =>
            this.enqueueArchitect(task, task.reviewRecovery!, reason || undefined),
          );
          return task;
        }
        if (
          task.resumeState === 'awaiting_review_checks' ||
          ((task.state === 'needs_input' || task.state === 'paused') &&
            canResumeInterruptedReviewWait(this.store, task)) ||
          (task.resumeState === 'fixing' && task.ciRepairRevision && !task.fixingMergeConflict)
        ) {
          if (task.resumeState === 'fixing') delete task.ciRepairRevision;
          this.state(task, 'awaiting_review_checks', 'Waiting for CI results before review');
          return task;
        }
        if (task.resumeState === 'awaiting_merge') {
          this.state(
            task,
            'awaiting_merge',
            'Review complete. Waiting for GitHub to merge the PR.',
          );
          return task;
        }
        if (
          task.resumeState === 'awaiting_checks' ||
          task.resumeState === 'awaiting_plan_approval'
        ) {
          this.state(task, task.resumeState, resumedProviderState);
          return task;
        }
        const interruptedFix = this.interruptedFixJob(task);
        if (interruptedFix && this.admittedCarriedFix(task, interruptedFix)) {
          if (await this.resumeCarriedFix(task, interruptedFix, { reason, check })) return task;
          throw new AppError(
            'stale_revision',
            'The PR changed during the interrupted fix. Inspect the preserved worker copy.',
          );
        }
        if (
          task.resumeState === 'fixing' &&
          (task.fixingMergeConflict ||
            (interruptedFix?.initialConflictBase && task.conflictFeedback))
        ) {
          const pr = await this.broker.readReviewPR(task, this.provider(prRef(task)));
          check?.();
          const next = interruptedFix && this.waitingFix(task, pr, interruptedFix, true);
          if (
            next?.publication &&
            (sameRevision(task.revision, pr) || (await this.targetAdvancedForFix(task, pr)))
          ) {
            check?.();
            await this.transferWaitingFix(task, pr, interruptedFix!, next, true);
            return task;
          }
          if (task.fixingMergeConflict) {
            const action = this.prAction(task, pr, { resumeRepair: true });
            if (action.kind !== 'repair')
              throw new AppError(
                action.kind === 'wait' ? 'automerge_disabled' : 'stale_revision',
                action.kind === 'wait'
                  ? action.reason
                  : 'The PR changed during conflict resolution. Inspect the preserved worker copy.',
              );
            await this.applyRepair(task, pr, action, { fixChecks: checks });
            return task;
          }
          if (
            !sameRevision(task.revision, pr) ||
            !sameOpenTarget(task.pr, pr) ||
            task.pr?.targetCloneUrl !== pr.targetCloneUrl
          )
            throw new AppError(
              'stale_revision',
              'The PR changed during conflict resolution. Inspect the preserved worker copy.',
            );
        }
        if (
          task.resumeState === 'fixing' &&
          hasReleasedReview(task) &&
          task.snapshot?.status === 'published'
        ) {
          this.store.transaction(() => {
            this.state(task, 'fixing', 'Resuming the author against the published feedback');
            this.store.enqueue(
              task,
              'author',
              'fix',
              'Continue the interrupted fix. Inspect the managed workspace and preserve existing changes. Address the current published feedback.',
            );
            this.store.event(id, 'human.resume', { reason });
          });
          return task;
        }
        const target = task.review
          ? task.reviewFinished && task.snapshot?.status !== 'published'
            ? 'awaiting_publication'
            : 'needs_input'
          : 'queued';
        if (resourcePaused) {
          this.store.transaction(() => {
            delete task.resourcePause;
            this.state(task, target, resumedProviderState);
            this.store.event(id, 'human.resume', { reason });
          });
          return task;
        }
        this.state(task, target, resumedProviderState);
      } else if (action === 'approve-plan') {
        if (task.state !== 'awaiting_plan_approval' || task.kind !== 'plan')
          throw new AppError('plan_not_ready', 'This plan is not ready for approval');
        const current = await this.broker.readReviewPR(task);
        const conflicts = await this.conflictingObservedMerge(task, current);
        const tracked = task.review && this.broker.hasReviewObservation(task, task.review);
        if (
          conflicts ||
          !sameRevision(current, task.revision) ||
          (!tracked && !samePullRequestTarget(task.pr, current)) ||
          (task.verifiedMerge &&
            (current.state !== 'merged' ||
              !sameReviewTarget(task.pr, current) ||
              current.mergeCommit !== task.verifiedMerge.mergeCommit))
        )
          throw new AppError('stale_plan', 'The plan changed after review');
        if (
          this.heldMergeReviewId(task) ||
          (task.mergeVerificationActive && task.previousPublishedReview)
        ) {
          if (!(await this.confirmHeldMerge(task, current))) return task;
          check?.();
          task.approvedAt = now();
          await this.finish(task);
        } else if (task.verifiedMerge) {
          if (!(await this.checkMergedFindings(task))) return task;
          check?.();
          task.approvedAt = now();
          task.pr = current;
          this.store.saveTask(task);
          await this.finish(task);
        } else {
          if (tracked && current.state === 'closed')
            throw new AppError('stale_plan', 'The reviewed pull request is closed');
          const checked =
            tracked || current.state === 'open'
              ? await this.confirmOpenReviewSources(task, current)
              : current;
          if (!checked) return task;
          if (
            (checked.state === 'open' || !tracked) &&
            (!(await this.confirmReviewCompletion(task, checked, undefined, check)) ||
              !(await this.confirmCompletedReview(task)))
          )
            return task;
          check?.();
          task.pr = checked;
          if (task.policy.requireChecks && !task.checksWaivedAt && checked.checks !== 'passing') {
            const gate = completionGate(task)!;
            this.state(task, gate.state, gate.reason);
            return task;
          }
          check?.();
          task.approvedAt = now();
          if (task.mergeVerificationActive) await this.finish(task);
          else
            this.finishReviewedTask(
              task,
              'Plan approved for implementation at this exact revision',
            );
        }
      } else if (action === 'waive-checks') {
        if (!canWaiveChecks(task.state) || !reason.trim())
          throw new AppError(
            'waiver_invalid',
            'A waiver requires a reason and a task waiting for CI checks',
            400,
          );
        const current = await this.broker.readReviewPR(task);
        if (
          !sameRevision(current, task.revision) ||
          (task.verifiedMerge &&
            (current.state !== 'merged' ||
              !sameReviewTarget(task.pr, current) ||
              current.mergeCommit !== task.verifiedMerge.mergeCommit))
        )
          throw new AppError(
            'stale_revision',
            'The PR changed; a waiver cannot apply to a new revision',
          );
        if (
          (this.heldMergeReviewId(task) ||
            (task.mergeVerificationActive && task.previousPublishedReview)) &&
          !(await this.confirmHeldMerge(task, current))
        )
          return task;
        if (
          task.state === 'awaiting_checks' &&
          current.state === 'open' &&
          (!(await this.confirmOpenReviewSources(task, current)) ||
            !(await this.confirmReviewCompletion(task, current, undefined, check)))
        )
          return task;
        check?.();
        task.checksWaivedAt = now();
        this.store.event(id, 'checks.waived', {
          reason,
          head: task.revision?.head,
        });
        if (task.state === 'awaiting_review_checks') this.store.saveTask(task);
        else await this.finish(task);
      } else {
        if (task.state !== 'complete')
          throw new AppError('not_complete', 'Only completed tasks can be reopened');
        if (isTicket(task)) {
          task.generation++;
          this.store.cancelJobs(id);
          this.onCancel(id);
          task.workerReport = undefined;
          task.reviewFinished = false;
          this.state(task, 'discussing', reason || 'Reopened by the user');
        } else {
          this.invalidate(task, task.pr);
          task.round = 0;
          this.state(task, 'queued', reason || 'Reopened by the user');
        }
      }
      this.store.event(id, `human.${action}`, { reason });
      return task;
    });
  }
  private recordedInputReply(task: Task, job: Job, before = Number.MAX_SAFE_INTEGER) {
    if (job.generation !== task.generation) return;
    const delivery = this.store.recordedDelivery(job, before);
    const accepted = this.store.recordedAgentReply(task.id, job.id, delivery?.eventId ?? before);
    const message = this.store.messageById(task.id, job.id);
    const ownMessage =
      message?.runId === job.id && message.sender === 'agent' && message.role === job.role;
    if (job.kind === 'chat' && !ownMessage) return;
    if (!delivery) {
      if (
        accepted &&
        accepted.result.checkedHead === task.revision?.head &&
        !this.store.replyPredatesAttempt(job, accepted, before)
      )
        return accepted;
      return;
    }
    const result = delivery.result;
    if (
      !result ||
      result.checkedHead !== task.revision?.head ||
      !ownMessage ||
      this.store.replyPredatesAttempt(job, delivery, before) ||
      !matchesRecordedReplyText(message.text, result.summary, true)
    )
      return;

    const matches = (reply: AgentResult, structured: boolean) =>
      reply.checkedHead === result.checkedHead &&
      reply.status === result.status &&
      matchesRecordedReplyText(message.text, reply.summary, structured) &&
      matchesRecordedReplyText(task.reason, reply.question || reply.summary, structured);
    if (!matches(result, true)) return;
    if (accepted) return matches(accepted.result, accepted.structured) ? delivery : undefined;
    if (!job.firstAttemptId) return;

    // The model can first answer on an intermediate run. Each transfer keeps
    // the same lineage and the cancelled run retains the response it carried.
    for (const previous of this.store.jobs(task.id).reverse()) {
      if (
        previous.status !== 'cancelled' ||
        previous.kind !== job.kind ||
        previous.role !== job.role ||
        previous.input !== job.input ||
        previous.generation >= job.generation ||
        (previous.firstAttemptId ?? previous.id) !== job.firstAttemptId ||
        !previous.deferredResult
      )
        continue;
      if (!matches(previous.deferredResult, true)) return;
      const origin = this.store.recordedAgentReply(task.id, previous.id, delivery.eventId);
      if (origin) return matches(origin.result, origin.structured) ? delivery : undefined;
    }
  }

  private interruptedInputOwner(task: Task, jobs: Job[]) {
    const state = this.store.db
      .prepare(
        "SELECT id,run_id,data,at FROM events WHERE task_id=? AND type='task.state' ORDER BY id DESC LIMIT 1",
      )
      .get(task.id);
    if (!state) return;
    const data = JSON.parse(String(state.data));
    if (
      data.state !== 'needs_input' ||
      data.reason !== task.reason ||
      data.generation !== task.generation ||
      (data.head && data.head !== task.revision?.head)
    )
      return;

    const before = Number(state.id);
    const named = jobs.find(({ id }) => id === state.run_id);
    const byId = new Map(jobs.map((job) => [job.id, job]));
    const priorState = this.store.db
      .prepare("SELECT max(id) AS id FROM events WHERE task_id=? AND type='task.state' AND id<?")
      .get(task.id, before);
    const messageEvent = this.store.db.prepare(
      `SELECT id FROM events WHERE task_id=? AND run_id=? AND type='message.created'
       AND json_extract(data,'$.messageId')=run_id ORDER BY id DESC LIMIT 1`,
    );
    for (const message of this.store.messages(task.id).reverse()) {
      if (!message.runId || message.id !== message.runId || message.sender !== 'agent') continue;
      if (message.runId === named?.id) break;
      const job = byId.get(message.runId);
      if (
        job?.status !== 'completed' ||
        job.role !== message.role ||
        job.generation !== task.generation
      )
        continue;
      const event = messageEvent.get(task.id, job.id);
      if (named && (!event || Number(event.id) <= before)) continue;
      if (event && Number(event.id) <= Number(priorState?.id ?? 0)) continue;
      const cut =
        (event && Number(event.id) > before) || message.at > String(state.at)
          ? Number.MAX_SAFE_INTEGER
          : before;
      const reply = this.recordedInputReply(task, job, cut);
      if (
        reply &&
        requestsHumanInput(reply.result) &&
        matchesRecordedReplyText(
          task.reason,
          reply.result.question || reply.result.summary,
          reply.structured,
        )
      )
        return { job, before: cut };
    }
    if (named)
      return {
        job: named,
        before,
        dispute: data.reviewDispute === 'daddy' ? ('daddy' as const) : undefined,
      };
  }

  recoverInterruptedJobs() {
    for (const task of this.store.tasks()) {
      const open = task.openReviewQuestion;
      this.preserveReviewQuestion(task);
      if (task.openReviewQuestion !== open) this.store.saveTask(task);
      if (
        task.ref.provider === 'github' &&
        !task.review &&
        !task.draftStart &&
        task.revision &&
        !task.inputRequest &&
        task.state === 'needs_input' &&
        task.reason.startsWith(
          `AppError: POST /repos/${task.ref.repo}/pulls/${task.ref.number}/reviews: HTTP `,
        ) &&
        /: HTTP (?:408|500|502|503|504)\b/.test(task.reason)
      ) {
        const marker = `daddyloop:${task.id}:${task.generation}:${task.round + 1}`;
        const digest = createHash('sha256').update(JSON.stringify(task.revision)).digest('hex');
        if (
          this.store.db
            .prepare(
              "SELECT 1 FROM operations WHERE task_id=? AND id=? AND request=? AND status='pending'",
            )
            .get(task.id, marker, digest)
        ) {
          task.round++;
          task.draftStart = { marker, revision: task.revision, retry: false };
          if (task.pendingAuthorHead === task.revision.head) task.pendingFix = undefined;
          this.state(task, 'queued', 'Waiting to retry the GitHub review draft');
        }
      }
      if (
        task.ref.provider === 'github' &&
        task.state === 'needs_input' &&
        !task.inputRequest &&
        task.review &&
        (task.reviewFinished || task.partialReview) &&
        task.reason.startsWith(
          `AppError: POST /repos/${task.ref.repo}/pulls/${task.ref.number}/reviews/${task.review.id}/events: HTTP `,
        ) &&
        /: HTTP (?:408|500|502|503|504)\b/.test(task.reason) &&
        this.store.db
          .prepare("SELECT 1 FROM operations WHERE task_id=? AND id=? AND status='pending'")
          .get(task.id, task.review.marker + ':publish')
      ) {
        this.state(task, 'awaiting_publication', 'Waiting to retry GitHub review publication');
      }
      if (task.latestClarification === undefined && task.state !== 'complete') {
        const review = this.store
          .jobs(task.id)
          .findLast((j) => j.kind === 'review' && j.input.startsWith(clarifiedReviewPrefix));
        if (review) {
          task.latestClarification = { text: review.input.slice(clarifiedReviewPrefix.length) };
          this.store.saveTask(task);
        }
      }

      // The outbox commits its receipt before sending the POST. A process can exit before
      // submit() records the response, so recover that window using the same request hash.
      if (
        isTicket(task) &&
        task.ref.provider === 'github' &&
        task.pendingAuthorHead &&
        !task.prLink &&
        task.resumeState === 'submitting' &&
        (task.state === 'submitting' ||
          (task.state === 'needs_input' && task.reason === interruptedSubmission)) &&
        this.store.db
          .prepare("SELECT 1 FROM operations WHERE id=? AND task_id=? AND status='pending'")
          .get('ticket-submit:' + task.id, task.id)
      ) {
        task.prLink = { generation: task.generation, head: task.pendingAuthorHead };
        this.state(
          task,
          'submitting',
          'Checking GitHub for the result of the previous PR creation',
        );
      }
      this.restoreProfileQuestion(task);
      this.restoreInterruptedQuestion(task);
      if (task.state !== 'needs_input' || task.inputRequest) continue;
      const jobs = this.store.jobs(task.id);
      const job = jobs.at(-1);
      if (
        !task.fixSave &&
        job?.status === 'failed' &&
        job.error === task.reason &&
        task.resumeState === 'fixing' &&
        !this.store.busy(task.id) &&
        this.queueConflictContinuation(task, job)
      )
        continue;
      const owner = this.interruptedInputOwner(task, jobs);
      const producer = owner?.job ?? job;
      if (!producer || producer.status !== 'completed' || (!owner && producer.kind === 'chat'))
        continue;
      const reply = this.recordedInputReply(task, producer, owner?.before);
      if (
        reply &&
        requestsHumanInput(reply.result) &&
        matchesRecordedReplyText(
          task.reason,
          reply.result.question || reply.result.summary,
          reply.structured,
        )
      ) {
        this.state(task, 'needs_input', task.reason, producer, owner?.dispute);
      }
    }
    for (const task of this.store.tasks())
      if (
        task.state === 'submitting' &&
        !(
          task.prLink?.generation === task.generation && task.prLink.head === task.pendingAuthorHead
        )
      )
        this.state(task, 'needs_input', interruptedSubmission);
    for (const job of this.store.jobs()) {
      if (job.kind !== 'review' || job.status !== 'running') continue;
      const task = this.store.getTask(job.taskId);
      const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
      if (
        task.reviewAdmission &&
        task.state === 'reviewing' &&
        task.generation === job.generation &&
        (!group ||
          (group.generation === job.groupGeneration &&
            !group.deletedAt &&
            !group.deletion &&
            group.daddyState !== 'paused' &&
            group.daddyState !== 'archived'))
      ) {
        // The persisted admission check has not completed. The reviewer never started.
        this.store.saveJob({ ...job, status: 'queued' });
      }
    }
    for (const job of this.store.jobs())
      if (
        job.status === 'running' ||
        (job.status === 'cancelled' &&
          job.errorCode !== 'review_admission_changed' &&
          job.errorCode !== 'recovery_handoff' &&
          job.generation === this.store.getTask(job.taskId).generation &&
          ['reviewing', 'fixing'].includes(this.store.getTask(job.taskId).state))
      ) {
        const pending = this.store.getTask(job.taskId);
        const deliveryStep =
          job.kind === 'fix' ? 'fixing' : job.kind === 'review' ? 'reviewing' : undefined;
        if (job.status === 'running' && deliveryStep) {
          const sameGeneration = pending.generation === job.generation;
          if (this.restoreDeliveryFailure(job)) continue;
          if (sameGeneration && pending.state === deliveryStep && !job.deferredResult) {
            if (job.kind === 'fix') job.deferredResult = this.savedFixReply(pending, job);
            if (!job.deferredResult) Object.assign(job, this.runtimeDelivery(pending, job));
          }
          if (job.deferredResult && (!sameGeneration || pending.state !== deliveryStep)) {
            // Delivery left the active step, or a more recent generation took over.
            job.status = sameGeneration ? 'completed' : 'cancelled';
            delete job.deferredResult;
            delete job.deferredResultRunId;
            delete job.reconcileDraftReads;
            delete job.deferredFixFeedback;
            job.finishedAt = now();
            this.store.transaction(() => {
              this.store.saveJob(job);
              this.store.event(job.taskId, `job.${job.status}`, { kind: job.kind }, job.id);
            });
            continue;
          }
          if (
            sameGeneration &&
            pending.state === deliveryStep &&
            (job.deferredResult ||
              (job.kind === 'fix' &&
                job.preparingCIFix &&
                sameRevision(pending.ciRepairRevision, pending.revision)))
          ) {
            // Continue result delivery or CI admission without replaying the model.
            job.status = 'queued';
            delete job.startedAt;
            delete job.finishedAt;
            this.store.saveJob(job);
            continue;
          }
        }
        if (
          job.status === 'running' &&
          pending.state === 'needs_input' &&
          !pending.inputRequest &&
          job.generation === pending.generation
        ) {
          const refusal = this.store.db
            .prepare(
              "SELECT at,json_extract(data,'$.error') AS error FROM events WHERE task_id=? AND run_id=? AND type='job.failed' ORDER BY id DESC LIMIT 1",
            )
            .get(job.taskId, job.id);
          // Match the exact failed run of the older service, even before its final job save.
          if (refusal && refusal.error === pending.reason) {
            const stopped = {
              ...job,
              status: 'failed' as const,
              error: pending.reason,
              finishedAt: String(refusal.at),
            };
            if (codexQuotaFailure(stopped)) {
              this.store.saveJob(stopped);
              continue;
            }
          }
        }
        if (
          job.kind === 'plan' &&
          !isTicket(pending) &&
          pending.state === 'fixing' &&
          pending.generation === job.generation &&
          pending.reviewRecovery?.runId === (job.firstAttemptId ?? job.id) &&
          !pending.reviewRecovery.plan
        ) {
          job.status = 'queued';
          delete job.finishedAt;
          delete job.startedAt;
          this.store.saveJob(job);
          this.store.event(
            pending.id,
            'review.architect_resumed',
            { reviewId: pending.reviewRecovery.reviewId },
            job.id,
          );
          continue;
        }
        this.store.transaction(() => {
          job.status = 'failed';
          job.error = interruptedByRestart;
          job.errorCode = 'server_restarted';
          job.finishedAt = now();
          this.store.saveJob(job);
          const task = this.store.getTask(job.taskId);
          if (task.state === 'awaiting_push' && task.pendingFix && task.pendingAuthorHead) return;
          if (
            job.kind === 'chat' &&
            task.state === 'needs_input' &&
            task.inputRequest?.generation === task.generation &&
            task.inputRequest.runId !== job.id
          ) {
            task.generation++;
            task.inputRequest.generation = task.generation;
            this.store.cancelJobs(task.id);
            this.store.saveTask(task);
            this.store.event(
              task.id,
              'job.interrupted',
              {
                previousGeneration: job.generation,
                generation: task.generation,
                preservedRequest: task.inputRequest.runId,
              },
              job.id,
            );
            return;
          }

          task.resumeState =
            job.kind === 'chat' &&
            task.state === 'needs_input' &&
            canResumeInterruptedReviewWait(this.store, task)
              ? 'awaiting_review_checks'
              : task.state;
          task.generation++;
          this.store.cancelJobs(task.id);
          this.state(task, 'needs_input', job.error);
          this.store.event(task.id, 'job.interrupted', {}, job.id);
        });
      }
  }
  private restoreDeliveryFailure(job: Job) {
    const failure = this.store.db
      .prepare(
        `SELECT at,data FROM events WHERE task_id=? AND run_id=? AND type='job.failed'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(job.taskId, job.id);
    if (!failure) return false;
    const { error, errorCode } = JSON.parse(String(failure.data));
    this.store.saveJob({
      ...job,
      status: 'failed',
      error,
      errorCode: errorCode ?? job.errorCode,
      finishedAt: String(failure.at),
    });
    return true;
  }

  private releasedFixFeedback(job: Job) {
    return this.fixFeedbackForRun(job.taskId, job.deferredResultRunId ?? job.id);
  }

  private fixFeedbackForRun(taskId: string, runId: string) {
    const row = this.store.db
      .prepare(
        `SELECT CASE type WHEN 'author.conflict_feedback' THEN json_extract(data,'$.snapshot')
            ELSE data END AS data
         FROM events WHERE task_id=? AND run_id=?
         AND type IN ('author.feedback_snapshot','author.conflict_feedback')
         ORDER BY id DESC LIMIT 1`,
      )
      .get(taskId, runId);
    return typeof row?.data === 'string' ? (JSON.parse(row.data) as ReviewSnapshot) : undefined;
  }

  hasAcceptedNativeResult(job: Job) {
    if (job.kind !== 'fix' && job.kind !== 'review') return false;
    const persisted = this.store.job(job.id);
    if (!persisted || persisted.status !== 'running') return false;
    if (persisted.deferredResult) return true;
    const task = this.store.getTask(job.taskId);
    return (
      task.generation === persisted.generation &&
      task.state === (job.kind === 'fix' ? 'fixing' : 'reviewing') &&
      !!this.runtimeDelivery(task, persisted)
    );
  }

  checkpointNativeReviewResult(jobId: string) {
    const job = this.store.job(jobId);
    if (
      job?.kind !== 'review' ||
      job.status !== 'running' ||
      job.deferredResult ||
      !job.checkedDraft
    )
      return;
    const task = this.store.getTask(job.taskId);
    if (task.generation !== job.generation || task.state !== 'reviewing') return;
    const delivery = this.runtimeDelivery(task, job);
    if (delivery?.deferredResult.status === 'completed')
      this.store.saveJob({ ...job, ...delivery });
  }

  private runtimeDelivery(task: Task, job: Job) {
    const codex = job.profile?.engine === 'codex';
    if (
      !job.profile ||
      (!codex && (job.kind !== 'review' || !job.checkedDraft)) ||
      isTicket(task) ||
      task.ref.provider === 'demo' ||
      (job.kind === 'review' && !task.review) ||
      (job.nativeReviewMarker && job.nativeReviewMarker !== task.review?.marker) ||
      (job.groupId && job.groupGeneration !== this.store.getGroup(job.groupId).generation)
    )
      return;
    const feedback = job.kind === 'fix' ? this.releasedFixFeedback(job) : undefined;
    if (
      job.kind === 'fix' &&
      task.review &&
      this.store.pendingReviewWrites(task.id, task.review.marker).length
    ) {
      // Older draft operations may belong to a confirmed publication that the
      // author already received. The delivery path will recheck it at the provider.
      if (
        feedback?.status !== 'published' ||
        !sameRevision(feedback.revision, task.review.revision) ||
        this.broker.hasUnsettledPublishedWrites(task, task.review, feedback)
      )
        return;
    }
    // Only the adapter's validated final result, after the tool chain settled, is deliverable.
    const reply = this.store.recordedAgentReply(task.id, job.id, Number.MAX_SAFE_INTEGER);
    if (!reply?.structured) return;
    if (job.kind === 'review') {
      const delivery = this.store.db
        .prepare(
          `SELECT type FROM events WHERE task_id=? AND run_id=? AND id>?
           AND type IN ('job.result_delivery_ready','job.result_delivery_blocked') ORDER BY id LIMIT 1`,
        )
        .get(task.id, job.id, reply.eventId);
      // A checked native review can be delivered by any adapter with an explicit
      // receipt. Only Codex can recover older replies without that receipt.
      if (delivery?.type === 'job.result_delivery_blocked' || (!codex && !delivery)) return;
      if (
        !delivery &&
        task.review &&
        this.store.pendingReviewWrites(task.id, task.review.marker).length
      )
        return;
      // Older workers recorded the tool name without a call ID on failure.
      // A later tool success alone cannot establish that the same write was confirmed.
      if (
        !delivery &&
        this.store.db
          .prepare(
            `SELECT 1 FROM events WHERE task_id=? AND run_id=? AND id<?
             AND type='tool.failed' AND json_extract(data,'$.tool')
             IN ('add_comment','edit_comment','remove_comment','set_summary','record_decision') LIMIT 1`,
          )
          .get(task.id, job.id, reply.eventId)
      )
        return;
    }
    const decoded = resultSchema.safeParse(reply.result);
    if (!decoded.success || decoded.data.checkedHead !== task.revision?.head) return;
    const result = { ...decoded.data, question: decoded.data.question ?? undefined };
    if (
      result.status !== 'completed' &&
      !requestsHumanInput(result) &&
      !(job.kind === 'review' && result.status === 'incomplete')
    )
      return;
    if (
      job.kind === 'fix' &&
      !feedback &&
      !sameRevision(task.ciRepairRevision, task.revision) &&
      !task.fixingMergeConflict
    )
      return;
    return {
      deferredResult: result,
      deferredResultRunId: job.id,
      deferredFixFeedback:
        feedback ?? (task.fixingMergeConflict ? publishedFixFeedback(task, job) : undefined),
    };
  }

  private async readConflictFeedback(task: Task, expected: ReviewSnapshot) {
    const feedback =
      task.conflictFeedback === undefined
        ? legacyConflictFeedback(this.store, task)
        : task.conflictFeedback;
    if (
      !feedback ||
      !sameRevision(expected.revision, feedback.snapshot.revision) ||
      feedbackFingerprint(expected) !== feedbackFingerprint(feedback.snapshot)
    )
      return;
    const handle = this.boundConflictReview(task, feedback)?.review;
    if (!handle) return;
    const snapshot = await this.provider(prRef(task)).getReview(prRef(task), handle);
    // The pinned publication can have a markerless summary. Read it by native ID
    // and require the exact contents, including the summary and author.
    if (
      expected.status === 'published' &&
      snapshot.status === 'published' &&
      (!handle.authorId || snapshot.authorId === handle.authorId) &&
      sameRevision(expected.revision, handle.revision) &&
      sameRevision(snapshot.revision, expected.revision) &&
      feedbackFingerprint(snapshot) === feedbackFingerprint(expected) &&
      !this.broker.hasUnsettledPublishedWrites(task, handle, snapshot)
    )
      return { handle, snapshot };
  }

  async checkConflictFix(
    task: Task,
    job: Job,
    pr: PullRequest,
    feedback = publishedFixFeedback(task, job),
    delivering = false,
  ) {
    const quota = job.quotaReview;
    if (
      this.quotaTargetMatches(task, job, pr) ||
      (!quota &&
        (await this.fixCanContinueOnAdvancedBase(task, pr, delivering || job.timeoutRetry)))
    ) {
      if (!feedback && !quota) return;
      const proof = feedback && (await this.readConflictFeedback(task, feedback));
      if (
        proof &&
        (!quota ||
          (proof.handle.id === quota.id &&
            sameRevision(proof.handle.revision, quota.publicationRevision ?? quota.revision) &&
            sameRevision(pr, quota.revision) &&
            feedbackFingerprint(proof.snapshot) === quota.fingerprint))
      )
        return;
    }
    throw new AppError('stale_revision', quota ? quotaReviewChanged : conflictFeedbackChanged);
  }

  private savedFixFeedback(task: Task, head: string): ReviewSnapshot | null | undefined {
    const pinned = task.pendingFix?.revision ?? task.revision;
    if (!pinned || sameRevision(task.ciRepairRevision, pinned)) return;
    const receipt = this.store.db
      .prepare(
        `SELECT data,coalesce(json_extract(data,'$.resultRunId'),run_id) AS run_id
         FROM events WHERE task_id=? AND type='author.fixes_saved'
         AND json_extract(data,'$.head')=? AND json_extract(data,'$.revision.head')=?
         AND json_extract(data,'$.branch')=? AND json_extract(data,'$.targetBranch')=?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(task.id, head, pinned.head, task.pr?.branch ?? '', task.pr?.targetBranch ?? '');
    if (!receipt) return;
    const saved = JSON.parse(String(receipt.data)) as {
      revision: Revision;
      feedbackHead?: string | null;
      feedbackFingerprint?: string;
    };
    if (!saved.feedbackFingerprint || !sameRevision(saved.revision, pinned)) return;
    const observed = this.fixFeedbackForRun(task.id, String(receipt.run_id));
    return (
      [observed, task.feedback].find(
        (candidate) =>
          candidate?.status === 'published' &&
          candidate.revision.head === saved.feedbackHead &&
          feedbackFingerprint(candidate) === saved.feedbackFingerprint,
      ) ?? null
    );
  }

  private async matchesPublishedFixFeedback(task: Task, expected: ReviewSnapshot) {
    if (task.fixingMergeConflict) return !!(await this.readConflictFeedback(task, expected));
    const review = task.review;
    if (
      expected.status !== 'published' ||
      !review ||
      !sameRevision(expected.revision, review.revision)
    )
      return false;
    const provider = this.provider(prRef(task));
    const observed = await provider.getReview(prRef(task), review);
    return (
      observed.status === 'published' &&
      sameRevision(observed.revision, expected.revision) &&
      !!publishedFeedbackForFingerprint(task, observed, feedbackFingerprint(expected)) &&
      !this.broker.hasUnsettledPublishedWrites(task, review, observed)
    );
  }

  private async checkFixDelivery(task: Task, job: Job, feedback?: ReviewSnapshot | null) {
    const pr = await this.broker.readReviewPR(task);
    if (task.fixingMergeConflict)
      return this.checkConflictFix(
        task,
        job,
        pr,
        feedback ?? this.releasedFixFeedback(job) ?? publishedFixFeedback(task, job),
        true,
      );

    const sameTarget = sameRevision(task.revision, pr) && sameOpenTarget(task.pr, pr);
    if (sameTarget || (await this.fixCanContinueOnAdvancedBase(task, pr))) {
      const expected = feedback ?? this.releasedFixFeedback(job);
      if (expected && (await this.matchesPublishedFixFeedback(task, expected))) return;
    }
    throw new AppError('stale_revision', 'The PR or published review changed before fix delivery.');
  }

  private savedFixReply(task: Task, job: Job): AgentResult | undefined {
    const save = task.fixSave;
    if (
      save?.confirmedUnchanged &&
      save.runId === job.id &&
      save.generation === job.generation &&
      sameRevision(save.revision, task.revision)
    )
      return { status: 'completed', checkedHead: save.revision.head, summary: save.summary };
    const receipt = this.store.db
      .prepare(
        `SELECT data FROM events WHERE task_id=? AND run_id=? AND type='author.fixes_saved'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(task.id, job.id);
    if (!receipt || !task.revision || task.pendingAuthorHead !== task.revision.head) return;
    const saved = JSON.parse(String(receipt.data));
    const message = this.store.messageById(task.id, job.id);
    // Older writers committed the response summary and the save receipt together.
    if (
      saved.head === task.pendingAuthorHead &&
      sameRevision(saved.revision, task.revision) &&
      (saved.resultRunId === undefined || saved.resultRunId === job.id) &&
      message?.runId === job.id &&
      message.sender === 'agent' &&
      message.role === 'author'
    )
      return { status: 'completed', checkedHead: task.revision.head, summary: message.text };
  }
  async preserveUnstartedCIFix(job: Job) {
    return this.lock(job.taskId, async () => {
      const current = this.store.jobs(job.taskId).find((candidate) => candidate.id === job.id);
      const task = this.store.getTask(job.taskId);
      if (
        !current?.preparingCIFix ||
        !['running', 'queued'].includes(current.status) ||
        task.state !== 'fixing' ||
        task.generation !== job.generation ||
        !sameRevision(task.ciRepairRevision, task.revision)
      )
        return false;
      job.status = 'queued';
      delete job.startedAt;
      delete job.finishedAt;
      this.store.saveJob(job);
      return true;
    });
  }
  async interruptTask(id: string, reason: string, source: string, running?: Job) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id);
      if (task.state === 'paused' || !this.store.busy(id)) return;
      // The old worker can stop just after a replacement was committed.
      if (
        running &&
        (task.generation !== running.generation ||
          !this.store
            .activeJobs(id)
            .some((job) => job.id === running.id && job.status === 'running'))
      )
        return;
      const active = this.store.activeJobs(id);
      const reviewerActive = active.some(
        (job) => job.role === 'reviewer' && job.status === 'running',
      );
      this.store.transaction(() => {
        if (source === 'resource.pause') {
          const report = active.find(
            (job) =>
              job.generation === task.generation &&
              job.kind === 'review' &&
              job.checkedDraft &&
              job.deferredResult?.status === 'completed',
          );
          task.resourcePause = {
            generation: task.generation + 1,
            at: now(),
            reviewJobId: report?.id,
          };
        }
        task.resumeState = task.state;
        task.generation++;
        if (reviewerActive) task.reviewFinished = false;
        this.store.cancelJobs(id);
        this.state(task, 'needs_input', reason);
      });
      this.onCancel(id);
      // Recovery uses the committed pause even if recording its diagnostic event is interrupted.
      this.store.event(id, source, { reason }, running?.id);
    });
  }
  async restorePendingConflict(
    id: string,
    pendingBase: (task: Task) => Promise<string | undefined>,
  ) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id);
      if (
        task.state !== 'needs_input' ||
        task.resumeState !== 'fixing' ||
        !task.fixingMergeConflict ||
        task.inputRequest ||
        task.fixSave ||
        task.pendingFix ||
        task.review ||
        !task.revision ||
        !autoMergeEnabled(this.store, task) ||
        this.store.busy(id)
      )
        return;
      const last = this.store.jobs(id).at(-1);
      if (
        last?.kind !== 'fix' ||
        last.status !== 'failed' ||
        last.generation !== task.generation ||
        last.error !== task.reason ||
        last.errorCode !== 'workspace_diverged'
      )
        return;
      const base = await pendingBase(task);
      if (!base || base === task.revision.base) return;
      // Older versions could start a fresh review after a timeout and repin the task
      // while the original merge was still open. Only restore a recorded repair revision.
      const row = this.store.db
        .prepare(
          `
        SELECT json_extract(r.data,'$.revision') revision FROM events r
        JOIN jobs j ON j.task_id=r.task_id AND json_extract(j.data,'$.generation')=json_extract(r.data,'$.generation')
        WHERE r.task_id=? AND r.type='revision.changed' AND json_extract(r.data,'$.revision.head')=?
          AND json_extract(r.data,'$.revision.base')=? AND j.status='failed'
          AND json_extract(j.data,'$.kind')='fix' AND json_extract(j.data,'$.errorCode')='run_timeout'
          AND EXISTS (SELECT 1 FROM events e WHERE e.task_id=r.task_id AND e.type='task.state'
            AND json_extract(e.data,'$.generation')=json_extract(r.data,'$.generation')
            AND json_extract(e.data,'$.reason')='Worker assigned to resolve the GitHub merge conflict')
        ORDER BY r.id DESC LIMIT 1`,
        )
        .get(id, task.revision.head, base);
      if (typeof row?.revision !== 'string') return;
      const pinned = JSON.parse(row.revision) as Revision;
      const provider = this.provider(prRef(task)),
        pr = await this.broker.readReviewPR(task, provider);
      if (
        !sameOpenTarget(task.pr, pr) ||
        pr.draft !== false ||
        pr.head !== pinned.head ||
        !(await provider.targetAdvanced?.(prRef(task), pinned.base, pr.base)) ||
        !autoMergeEnabled(this.store, task)
      )
        return;
      this.store.transaction(() => {
        task.revision = pinned;
        task.generation++;
        this.store.event(task.id, 'revision.changed', {
          revision: pinned,
          generation: task.generation,
        });
        this.enqueueConflictContinuation(task, last);
      });
    });
  }
  private queueConflictContinuation(task: Task, job: Job) {
    if (
      job.kind !== 'fix' ||
      job.role !== 'author' ||
      job.errorCode !== 'run_timeout' ||
      task.generation !== job.generation ||
      !task.fixingMergeConflict ||
      task.pendingFix ||
      !task.authorWorktree ||
      !autoMergeEnabled(this.store, task)
    )
      return false;
    this.store.transaction(() => this.enqueueConflictContinuation(task, job));
    return true;
  }
  private enqueueConflictContinuation(task: Task, job: Job) {
    this.store.saveJob(job);
    this.state(task, 'fixing', conflictTimeoutRetryReason);
    const retry = this.store.enqueue(
      task,
      'author',
      'fix',
      'Continue the interrupted conflict repair in the same working copy. Inspect the partial resolution, finish the remaining files and run the checks.',
    );
    retry.timeoutRetry = true;
    retry.notBefore = new Date(Date.now() + (job.timeoutRetry ? 300000 : 30000)).toISOString();
    this.store.saveJob(retry);
    this.store.event(
      task.id,
      'conflict.timeout_retry',
      { previousRun: job.id, notBefore: retry.notBefore },
      retry.id,
    );
  }
  failJob(job: Job, error: unknown) {
    if (codexQuotaFailure(job)) {
      this.store.transaction(() => {
        job.finishedAt = now();
        this.store.saveJob(job);
        this.codexQuota?.hold();
        this.recordJobFailure(job, error, true);
      });
    } else {
      const task = this.store.getTask(job.taskId);
      if (!task.fixSave && task.state === 'fixing' && this.queueConflictContinuation(task, job))
        return;
      this.store.transaction(() => this.recordJobFailure(job, error, false));
    }
  }
  private recordJobFailure(job: Job, error: unknown, quota: boolean) {
    const task = this.store.getTask(job.taskId);
    if (task.generation !== job.generation || task.state === 'paused') return;
    if (
      task.state === 'needs_input' &&
      ((quota && task.inputRequest) ||
        (job.kind === 'chat' && this.coordinationBlocker(task)?.question))
    ) {
      this.store.event(task.id, 'job.failed', { error: redact(String(error)) }, job.id);
      return;
    }
    task.resumeState = task.state;
    if (quota) task.quotaResumeRunId = job.id;
    if (job.role === 'reviewer') task.reviewFinished = false;
    const reason = redact(String(error));
    if (job.kind === 'fix' && task.pendingFix && task.pendingAuthorHead) {
      task.resumeState = 'awaiting_push';
      this.state(
        task,
        'needs_input',
        `Saved fix ${task.pendingAuthorHead} is preserved. ${reason}`,
      );
    } else {
      this.state(task, 'needs_input', quota ? quotaWaitReason : reason);
    }
    this.store.event(
      task.id,
      'job.failed',
      { error: redact(String(error)), errorCode: job.errorCode },
      job.id,
    );
  }
  defaultAgents(): AgentProfiles {
    return this.store.setting<AgentProfiles>('agents.defaults') ?? inheritedProfiles();
  }
  effectiveAgents(task: Task): AgentProfiles {
    return {
      ...this.defaultAgents(),
      ...task.agents,
      ...(task.groupId ? { daddy: this.store.getGroup(task.groupId).daddy } : {}),
    };
  }
  setDefaultAgents(profiles: AgentProfiles) {
    this.store.setSetting('agents.defaults', profiles);
    return profiles;
  }
  applyAuthorProfile(task: Task, profile: AgentProfile) {
    const agents = this.effectiveAgents(task);
    if (agents.worker.engine !== profile.engine) {
      this.store.event(task.id, 'agent.engine_changed', {
        previous: agents.worker.engine,
        current: profile.engine,
        thread: task.authorThreadId,
      });
      task.authorThreadId = undefined;
    }
    task.agents = { ...agents, worker: profile };
  }

  private advanceProfileGeneration(task: Task) {
    const request =
      task.inputRequest?.generation === task.generation ? task.inputRequest : undefined;
    task.generation++;
    if (request) request.generation = task.generation;
  }

  /** Called under the task lock and in the same transaction as the slot update. */
  reconfigureTaskRuns(
    task: Task,
    role: Job['role'],
    profile: AgentProfile,
    canInterrupt: (id: string) => boolean,
  ) {
    const jobs = this.store.activeJobs(task.id).filter((job) => job.generation === task.generation);
    const previous = jobs.find(
      (job) =>
        job.role === role &&
        job.kind !== 'plan' &&
        job.status === 'running' &&
        canInterrupt(job.id) &&
        !sameAgentProfile(job.profile, profile),
    );
    const previousGeneration = task.generation;
    if (previous) this.advanceProfileGeneration(task);
    if (role === 'author') {
      this.applyAuthorProfile(task, profile);
      if (task.workerRequest?.profile) task.workerRequest.profile = profile;
    }
    this.store.saveTask(task);

    for (const job of jobs) {
      if (job.status !== 'queued') continue;
      job.generation = task.generation;
      if (job.role === role && job.kind !== 'plan') job.profile = profile;
      this.store.saveJob(job);
    }
    if (!previous) return false;

    this.store.saveJob({ ...previous, status: 'cancelled', finishedAt: now() });
    const resumed: Job = {
      ...previous,
      id: randomUUID(),
      firstAttemptId: previous.firstAttemptId ?? previous.id,
      generation: task.generation,
      profile,
      status: 'queued',
      startedAt: undefined,
      firstStartedAt: undefined,
      chatClaimEventId: undefined,
      finishedAt: undefined,
      threadId: undefined,
      turnId: undefined,
      notBefore: undefined,
      error: undefined,
      createdAt: now(),
    };
    this.store.saveJob(resumed);
    this.store.event(
      task.id,
      'job.queued',
      {
        role: resumed.role,
        kind: resumed.kind,
        replaces: previous.id,
        previousGeneration,
        generation: task.generation,
        carried: jobs.filter((job) => job.status === 'queued').map(({ id }) => id),
      },
      resumed.id,
    );
    return true;
  }

  async setTaskAgent(id: string, role: 'author' | 'reviewer', profile: AgentProfile) {
    const existing = this.store.getTask(id);
    return this.lock(
      existing.groupId && role === 'reviewer' ? `group:${existing.groupId}` : id,
      async () => {
        const task = this.store.getTask(id);
        const previousGeneration = task.generation;
        return this.store.transaction(() => {
          if (role === 'reviewer' && task.groupId) {
            if (
              this.store
                .jobs()
                .some(
                  (job) =>
                    job.groupId === task.groupId &&
                    job.role === 'reviewer' &&
                    ['queued', 'running'].includes(job.status),
                )
            )
              throw new AppError(
                'reviewer_busy',
                'Wait for the shared reviewer queue to become idle before changing its model',
              );
            const group = this.store.getGroup(task.groupId);
            if (group.daddy.engine !== profile.engine) {
              this.store.event(id, 'agent.engine_changed', {
                previous: group.daddy.engine,
                current: profile.engine,
                coordination: group.daddyThreadId,
                review: group.reviewerThreadId,
              });
              group.daddyThreadId = undefined;
              group.reviewerThreadId = undefined;
            }
            group.daddy = profile;
            group.generation++;
            this.store.saveGroup(group);
          } else {
            if (this.store.busy(id))
              throw new AppError(
                'task_busy',
                'Wait for this task to become idle before changing its model',
              );
            if (role === 'author') {
              this.applyAuthorProfile(task, profile);
              if (task.workerRequest) task.workerRequest.profile = profile;
            } else {
              const agents = this.effectiveAgents(task);
              if (agents.daddy.engine !== profile.engine) {
                this.store.event(id, 'agent.engine_changed', {
                  previous: agents.daddy.engine,
                  current: profile.engine,
                  thread: task.reviewerThreadId,
                });
                task.reviewerThreadId = undefined;
              }
              task.agents = { ...agents, daddy: profile };
            }
            const stopped = this.quotaStoppedJob(task);
            if (stopped) task.quotaResumeRunId = stopped.id;
            task.contextVersion++;
            this.advanceProfileGeneration(task);
            this.store.saveTask(task);
          }
          this.store.event(id, 'agents.updated', {
            role,
            generation: task.generation,
            previousGeneration,
            profile,
            groupId: role === 'reviewer' ? task.groupId : undefined,
          });
          return this.effectiveAgents(this.store.getTask(id));
        });
      },
    );
  }
  async createTicket(input: {
    replyTo?: Task['replyTo'];
    ref: TicketRef;
    source: TicketSource;
    repoPath: string;
    repository: NonNullable<Task['ticketRepository']>;
    requirements?: string;
    parentTaskId?: string;
    agents?: AgentProfiles;
    groupId?: string;
    groupGeneration?: number;
    workspaceId?: string;
    scope?: string;
    workspaceIsolation?: Workspace['copyMode'];
    createdByAction?: string;
    dependsOn?: string[];
    workerRequest?: WorkerRequest;
    startImplementation?: boolean;
    architectProfile?: AgentProfile;
    reportOnly?: boolean;
    validatePlan?: boolean;
    id?: string;
    onCommit?: (task: Task) => void;
  }) {
    if (
      this.store
        .tasks()
        .some((task) => task.source?.url === input.source.url && task.state !== 'complete')
    )
      throw new AppError('already_attached', 'This ticket already has an active task');
    const parent = input.parentTaskId ? this.store.getTask(input.parentTaskId) : undefined;
    const create = async () => {
      if (
        this.store
          .tasks()
          .some((task) => task.source?.url === input.source.url && task.state !== 'complete')
      )
        throw new AppError('already_attached', 'This ticket already has an active task');
      const parent = input.parentTaskId ? this.store.getTask(input.parentTaskId) : undefined;
      let group: ReviewGroup;
      if (input.groupId) {
        group = this.store.getGroup(input.groupId);
        if (group.deletedAt || group.deletion)
          throw new AppError('session_deleting', 'This session is being deleted');
        if (input.groupGeneration !== undefined && group.generation !== input.groupGeneration)
          throw new AppError(
            'stale_daddy',
            'The daddy session changed while the ticket was being imported',
          );
        if (parent?.groupId && parent.groupId !== group.id)
          throw new AppError('wrong_session', 'The parent belongs to another daddy session');
      } else if (parent?.groupId) group = this.store.getGroup(parent.groupId);
      else if (parent) {
        if (this.store.busy(parent.id))
          throw new AppError(
            'task_busy',
            'Wait for the parent to become idle before creating its shared review group',
          );
        group = {
          id: randomUUID(),
          rootTaskId: parent.id,
          title: parent.title,
          requirements: parent.requirements,
          source: parent.source,
          daddy: this.effectiveAgents(parent).daddy,
          reviewerThreadId: parent.reviewerThreadId,
          generation: 1,
          createdAt: now(),
          updatedAt: now(),
        };
        parent.groupId = group.id;
      } else
        group = {
          id: randomUUID(),
          rootTaskId: '',
          title: input.source.title,
          source: input.source,
          requirements: input.requirements ?? (input.source.body || input.source.title),
          daddy: input.agents?.daddy ?? this.defaultAgents().daddy,
          generation: 1,
          createdAt: now(),
          updatedAt: now(),
        };
      if (group.deletedAt || group.deletion)
        throw new AppError('session_deleting', 'This session is being deleted');
      if (input.startImplementation) {
        if (group.daddyState === 'paused' || group.daddyState === 'archived')
          throw new AppError('daddy_paused', 'Resume daddy before sending another message');
        const slot = input.workerRequest?.slot;
        const capacity = group.requestedWorkerLimit ?? group.workerLimit ?? 1;
        if (slot !== undefined && (!Number.isInteger(slot) || slot < 1 || slot > capacity))
          throw new AppError('unknown_worker', 'Choose a worker from this session', 422);
      }
      if (
        (parent || input.groupId) &&
        input.agents?.daddy &&
        (['engine', 'model', 'effort'] as const).some(
          (key) => input.agents!.daddy[key] !== group.daddy[key],
        )
      )
        throw new AppError(
          'shared_reviewer',
          'Child tickets inherit the group reviewer; change it in the group model settings',
        );
      const task: Task = {
        id: input.id ?? randomUUID(),
        title: input.source.title,
        kind: 'code',
        planning: input.validatePlan ? {} : undefined,
        architectProfile: input.architectProfile,
        reportOnly: input.reportOnly || undefined,
        ref: input.ref,
        source: input.source,
        repoPath: input.repoPath,
        ticketRepository: input.repository,
        replyTo: input.replyTo,
        requirements: input.requirements ?? (input.source.body || input.source.title),
        parentTaskId: parent?.id,
        groupId: group.id,
        workspaceId: input.workspaceId ?? group.workspaceId,
        scope: input.scope,
        workspaceIsolation: input.workspaceIsolation ?? group.workspace?.copyMode,
        createdByAction: input.createdByAction,
        dependsOn: input.dependsOn,
        agents: {
          worker:
            input.workerRequest?.profile ??
            input.agents?.worker ??
            group.worker ??
            this.defaultAgents().worker,
          daddy: group.daddy,
        },
        workerRequest: group.orchestrated
          ? (input.workerRequest ?? { profile: input.agents?.worker })
          : undefined,
        policy: { ...defaultPolicy },
        state: 'discussing',
        reason: group.orchestrated
          ? 'Waiting for daddy to assign this task.'
          : 'Ticket imported. The author is reading it before implementation.',
        generation: 1,
        contextVersion: 1,
        round: 0,
        noProgress: 0,
        summary: '',
        revision: {
          head: input.repository.baseHead,
          base: input.repository.baseHead,
          start: input.repository.baseHead,
        },
        createdAt: now(),
        updatedAt: now(),
      };
      task.ticketRepository!.branch = `daddyloop/${task.id}`;
      group.rootTaskId ||= task.id;
      this.store.transaction(() => {
        this.store.saveGroup(group);
        if (parent) this.store.saveTask(parent);
        this.store.saveTask(task);
        this.store.event(task.id, 'ticket.imported', {
          source: input.source.url,
          groupId: group.id,
          parentTaskId: parent?.id,
          dispatched: input.startImplementation,
        });
        if (input.startImplementation) this.queueImplementation(task, input.createdByAction);
        else if (!group.orchestrated)
          this.store.enqueue(
            task,
            'author',
            'chat',
            'Read the ticket and inspect the repository. Explain your understanding, an implementation approach, and any concrete questions. This is discussion only; do not edit files yet.',
          );
        input.onCommit?.(task);
      });
      return task;
    };
    return parent ? this.lock(parent.id, create) : create();
  }
  updateTicketRequirements(task: Task, requirements?: string) {
    if (requirements === undefined || sameTicketRequirements(task, requirements)) return;
    task.requirements = requirements;
    // Keep the historical answer in messages and prevent recovery from promoting it again.
    task.latestClarification = null;
    // The old scheduler instruction and its plan both refer to the superseded brief.
    if (task.planning) task.planning = {};
  }
  async implement(
    id: string,
    actionId?: string,
    instruction?: string,
    validatePlan?: boolean,
    architectProfile?: AgentProfile,
    commit?: {
      groupGeneration: number;
      workerRequest?: WorkerRequest;
      requirements?: string;
      onCommit?: (task: Task, queued?: boolean) => void;
    },
  ) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id);
      if (commit && task.groupId) {
        const group = this.store.getGroup(task.groupId);
        if (group.generation !== commit.groupGeneration)
          throw new AppError('stale_session', 'This session changed. Open its settings again.');
        if (isTicket(task) && task.state === 'implementing') {
          if (commit.onCommit) this.store.transaction(() => commit.onCommit!(task, false));
          return task;
        }
        if (!isTicket(task) || task.state !== 'discussing' || this.store.busy(id))
          throw new AppError(
            'ticket_already_active',
            `Task ${taskReference(task)} is ${task.state}. Open the existing task to continue.`,
            409,
            { id: task.id, state: task.state },
          );
        const slot = commit.workerRequest?.slot;
        const capacity = group.requestedWorkerLimit ?? group.workerLimit ?? 1;
        if (slot !== undefined && (!Number.isInteger(slot) || slot < 1 || slot > capacity))
          throw new AppError('unknown_worker', 'Choose a worker from this session', 422);
      }
      if (!isTicket(task))
        throw new AppError(
          'already_in_review',
          'This task already has a PR; use the review/fix cycle',
        );
      if (this.store.db.prepare('SELECT 1 FROM operations WHERE id=?').get('ticket-submit:' + id))
        throw new AppError(
          'submission_pending',
          'Reconcile the existing PR submission before changing implementation again',
        );
      if (task.state === 'paused' || this.store.busy(id))
        throw new AppError(
          'task_busy',
          'Resume or wait for the current discussion before implementing',
        );
      this.store.transaction(() => {
        if (commit?.workerRequest) {
          task.workerRequest = commit.workerRequest;
          const group = task.groupId ? this.store.getGroup(task.groupId) : undefined;
          const slots = group ? workerSlots(this.store, group) : [];
          const assigned = slots.find((slot) => slot.taskId === task.id);
          const requested = commit.workerRequest.slot;
          if (group && assigned) {
            if (requested !== undefined && requested !== assigned.number) {
              delete assigned.taskId;
              saveWorkerSlots(this.store, group, slots);
            } else if (commit.workerRequest.profile) {
              assigned.profile = commit.workerRequest.profile;
              saveWorkerSlots(this.store, group, slots);
            }
          }
          this.applyAuthorProfile(
            task,
            commit.workerRequest.profile ??
              (assigned?.taskId ? assigned.profile : undefined) ??
              group?.worker ??
              this.defaultAgents().worker,
          );
        }
        this.updateTicketRequirements(task, commit?.requirements);
        if (architectProfile) task.architectProfile = architectProfile;
        if (validatePlan === true) task.planning ??= {};
        if (validatePlan === false && !sameRevision(task.planning?.result?.revision, task.revision))
          delete task.planning;
        this.queueImplementation(task, actionId, instruction);
        commit?.onCommit?.(task);
      });
      return task;
    });
  }
  async checkImplementationPlan(job: Job) {
    return this.lock(job.taskId, async () => {
      const task = this.store.getTask(job.taskId);
      if (task.generation !== job.generation || task.state !== 'implementing') return false;
      if (!task.planning || sameRevision(task.planning.result?.revision, task.revision))
        return true;
      this.store.transaction(() =>
        this.queueImplementation(task, undefined, task.planning?.instruction),
      );
      return false;
    });
  }
  private queueImplementation(task: Task, actionId?: string, instruction?: string) {
    if (task.workerReport) {
      task.workerReport = undefined;
      task.reviewFinished = false;
      task.summary = '';
    }
    task.resumeState = 'implementing';
    if (task.planning && !sameRevision(task.planning.result?.revision, task.revision)) {
      delete task.planning.result;
      if (instruction) task.planning.instruction = instruction;
      this.state(task, 'implementing', 'Checking architecture and implementation plan');
      const plan = this.store.enqueue(
        task,
        'author',
        'plan',
        task.planning.instruction ?? 'Validate the task plan before implementation.',
        actionId,
      );
      task.planning.activeRunId = plan.id;
      this.store.saveTask(task);
      return;
    }
    this.state(task, 'implementing', 'The worker is carrying out the task');
    this.store.enqueue(
      task,
      'author',
      'implement',
      instruction ??
        'Carry out the task according to the original requirements and discussion. Verify the outcome and report what was accomplished. The service saves any code changes and handles submission. Do not commit, push or create a PR yourself.',
      actionId,
    );
  }
  async retryTicket(id: string) {
    const task = this.store.getTask(id);
    if (!isTicket(task) || task.workerReport) return this.review(id, true);
    if (this.store.db.prepare('SELECT 1 FROM operations WHERE id=?').get('ticket-submit:' + id))
      throw new AppError(
        'submission_pending',
        `Open the task report in the daddy session and use Submit for review to reconcile the existing PR.`,
      );
    if (task.state === 'paused' || this.store.busy(id))
      throw new AppError('task_busy', 'Resume or wait for the current task before retrying');
    const previous = this.store
      .jobs(id)
      .filter((job) => ['failed', 'cancelled'].includes(job.status))
      .at(-1);
    if (previous?.kind === 'implement' || previous?.kind === 'plan') return this.implement(id);
    return this.lock(id, async () => {
      const current = this.store.getTask(id);
      if (!isTicket(current) || current.state === 'paused' || this.store.busy(id))
        throw new AppError('task_busy', 'The task changed before the retry');
      this.state(current, 'discussing', 'Retrying the ticket conversation');
      this.store.enqueue(
        current,
        previous?.role ?? 'author',
        'chat',
        previous?.input ??
          'Continue discussing the ticket and explain the next steps. Do not edit files yet.',
      );
      return current;
    });
  }
  async linkPR(id: string, ref: PRRef, expectedGeneration?: number, expectedHead?: string) {
    return this.lock(id, async () => {
      const task = this.store.getTask(id);
      if (
        !isTicket(task) ||
        this.store.busy(id) ||
        task.state === 'paused' ||
        (expectedGeneration !== undefined && task.generation !== expectedGeneration)
      )
        throw new AppError(
          'task_busy',
          'Only an unchanged, idle ticket task can be connected to a PR',
        );
      if (
        ref.provider !== task.ref.provider ||
        ref.host !== task.ref.host ||
        ref.repo.toLowerCase() !== task.ref.repo.toLowerCase()
      )
        throw new AppError(
          'repository_mismatch',
          'The PR must belong to this task’s configured repository',
        );
      if (expectedHead && task.pendingAuthorHead !== expectedHead)
        throw new AppError(
          'submitted_head_changed',
          'The task now has a different saved commit. Inspect the submission before connecting.',
        );
      // The persisted ref still points to the ticket until the candidate PR passes validation.
      const pr = await this.broker.readReviewPR({ ...task, ref });
      if (expectedHead && pr.head !== expectedHead)
        throw new AppError(
          'submitted_head_changed',
          'The PR does not point to the submitted implementation; inspect it before connecting',
        );
      if (
        ref.provider === 'github' &&
        task.ticketRepository &&
        (pr.branch !== task.ticketRepository.branch ||
          pr.targetBranch !== task.ticketRepository.baseBranch)
      )
        throw new AppError(
          'submitted_branch_changed',
          'The PR branches changed after submission; inspect it before connecting.',
        );
      if (pr.state !== 'open') throw new AppError('pr_closed', 'Connect an open PR');
      if (
        this.store
          .tasks()
          .some(
            (other) => other.id !== id && other.ref.url === ref.url && other.state !== 'complete',
          )
      )
        throw new AppError('already_attached', 'This PR is already attached');
      task.ref = ref;
      delete task.prLink;
      task.pr = pr;
      task.revision = revisionOf(pr);
      task.generation++;
      task.review = undefined;
      task.snapshot = undefined;
      task.reviewFinished = false;
      task.round = 0;
      this.state(task, 'queued', 'PR connected. The shared reviewer will check this revision.');
      this.store.event(id, 'ticket.pr_connected', { ref });
      return task;
    });
  }
}
