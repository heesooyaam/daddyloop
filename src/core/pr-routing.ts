import {
  sameRevision,
  type AgentResult,
  type Job,
  type PullRequest,
  type ReviewSnapshot,
  type Task,
} from './types.js';

type BranchTarget = Pick<PullRequest, 'branch' | 'targetBranch' | 'cloneUrl' | 'targetCloneUrl'>;

function sameBranchTarget(expected: BranchTarget | undefined, current: PullRequest) {
  return (
    !!expected &&
    current.branch === expected.branch &&
    current.targetBranch === expected.targetBranch &&
    current.cloneUrl === expected.cloneUrl &&
    (!expected.targetCloneUrl || current.targetCloneUrl === expected.targetCloneUrl)
  );
}

export function samePullRequestTarget(expected: PullRequest | undefined, current: PullRequest) {
  return sameBranchTarget(expected, current);
}

export function canVerifyMerge(task: Pick<Task, 'state' | 'pr'>) {
  return (
    task.state === 'needs_input' || (task.state === 'awaiting_merge' && task.pr?.state === 'merged')
  );
}

export function sameMergedRevision(expected: PullRequest, current: PullRequest) {
  return (
    expected.state === 'merged' &&
    current.state === 'merged' &&
    current.mergeCommit === expected.mergeCommit &&
    samePullRequestTarget(expected, current) &&
    sameRevision(expected, current)
  );
}

export function sameOpenTarget(expected: BranchTarget | undefined, current: PullRequest) {
  return current.state === 'open' && sameBranchTarget(expected, current);
}

export function sameReviewTarget(
  expected: (BranchTarget & Pick<PullRequest, 'targetCloneUrl'>) | undefined,
  current: PullRequest,
) {
  return sameBranchTarget(expected, current) && expected?.targetCloneUrl === current.targetCloneUrl;
}

// An open PR submitted for review as a draft can stay a draft. An owner
// moving a ready PR back to draft must stop the current review.
export function draftBlocksReview(
  previous: PullRequest | undefined,
  current: PullRequest,
  observedReady = false,
) {
  return (
    current.draft === true &&
    (current.state !== 'open' || previous?.draft !== true || observedReady)
  );
}

export function hasReleasedReview(task: Task) {
  return (
    task.reviewFinished ||
    (!!task.partialReview &&
      task.review?.id === task.partialReview.reviewId &&
      task.snapshot?.status === 'published' &&
      task.snapshot.comments.length > 0)
  );
}
const dirtyConflictCopy =
  'AppError: The worker copy contains earlier changes. Inspect them before resolving the merge conflict.';
export function staleConflictPreparationReason(reason: string | undefined) {
  return (
    reason === dirtyConflictCopy ||
    reason === 'AppError: The worker copy has no pending merge of the expected target commit.' ||
    reason ===
      'AppError: The PR changed before the queued job started. Reconcile and review the new revision.'
  );
}
export function staleConflictPreparation(task: Task) {
  return (
    task.state === 'needs_input' &&
    task.fixingMergeConflict === true &&
    !task.pendingFix &&
    task.resumeState === 'fixing' &&
    staleConflictPreparationReason(task.reason)
  );
}

export interface PrEvidence {
  admittingRepairId?: string;
  unstartedConflict?: boolean;
  retainedReviewIsAcceptedPublication?: boolean;
  // Supplied after reading the native review. Cached task.snapshot is not fresh publication evidence.
  nativeReview?: ReviewSnapshot;
  resumeRepair?: boolean;
  report?: { kind: 'review' | 'fix'; result: AgentResult };
}

export type PrAction =
  | {
      kind: 'repair';
      preparation: 'clean' | 'retire-draft' | 'checkpoint' | 'preserve-checkpoint' | 'resume';
    }
  | { kind: 'wait'; reason: string }
  | {
      kind:
        | 'wait-mergeability'
        | 'read-native-review'
        | 'target-changed'
        | 'finish-running-review'
        | 'continue-repair'
        | 'inspect-repair'
        | 'publish-findings'
        | 'publish-review'
        | 'fix-findings'
        | 'fix-published'
        | 'confirm-merge'
        | 'confirm-fix'
        | 'check-review-ci'
        | 'check-fix-base'
        | 'check-plan-base'
        | 'hold-incomplete'
        | 'finish'
        | 'refresh'
        | 'merge'
        | 'review'
        | 'continue';
    };

const repairableStates = new Set<Task['state']>([
  'queued',
  'awaiting_review_checks',
  'awaiting_checks',
  'awaiting_plan_approval',
  'awaiting_merge',
  'complete',
]);
export const confirmedAutoMergeConflict = (pr: PullRequest, enabled: boolean) =>
  enabled && pr.draft === false && pr.mergeConflict === true;

export function blocksIndependentReviewForConflict(task: Task, pr: PullRequest, enabled: boolean) {
  return (
    confirmedAutoMergeConflict(pr, enabled) &&
    !needsFeedbackRecheck(task, pr) &&
    (!task.pendingAuthorHead || task.pendingAuthorHead === pr.head)
  );
}

const wait = (reason: string): PrAction => ({ kind: 'wait', reason });

// Pure routing policy. All callers describe the observed work, independently of who noticed the PR.
export function nextPrAction(
  task: Task,
  pr: PullRequest,
  facts: PrEvidence & { autoMerge: boolean; jobs: Job[]; mergePending: boolean },
): PrAction {
  const { autoMerge: enabled, jobs, mergePending, report, nativeReview, resumeRepair } = facts;
  if (mergePending) return { kind: 'confirm-merge' };
  if (
    !task.pr &&
    pr.state === 'open' &&
    !task.review &&
    !task.pendingFix &&
    !task.pendingAuthorHead &&
    !task.fixingMergeConflict
  )
    return { kind: 'refresh' };
  if (!sameOpenTarget(task.pr, pr)) {
    if (task.fixingMergeConflict && task.state === 'fixing') return { kind: 'inspect-repair' };
    return { kind: 'target-changed' };
  }
  const pinned = task.revision;
  const sameHead = pinned?.head === pr.head;
  const unchanged = sameRevision(pinned, pr);
  const unstarted =
    facts.unstartedConflict &&
    enabled &&
    pr.draft === false &&
    sameHead &&
    task.pr?.targetCloneUrl === pr.targetCloneUrl &&
    !task.inputRequest &&
    !needsFeedbackRecheck(task, pr);
  const conflict = !needsFeedbackRecheck(task, pr) && confirmedAutoMergeConflict(pr, enabled);
  const waitingFix = (): PrAction => {
    if (pr.mergeable == null) return { kind: 'wait-mergeability' };
    return conflict
      ? { kind: 'repair', preparation: 'preserve-checkpoint' }
      : { kind: 'fix-published' };
  };
  if (resumeRepair && task.resumeState === 'fixing' && !jobs.length) {
    if (unstarted && facts.retainedReviewIsAcceptedPublication) return waitingFix();
    if (task.fixingMergeConflict) {
      if (!enabled) return wait('Enable auto-merge before resuming conflict resolution.');
      return unchanged && pr.draft === false
        ? { kind: 'repair', preparation: 'resume' }
        : { kind: 'inspect-repair' };
    }
  }
  if (task.state === 'paused') return wait('Paused');
  if (
    (task.pendingFix && (task.pendingAuthorHead !== pr.head || !unchanged)) ||
    (task.state === 'awaiting_push' &&
      task.pendingAuthorHead &&
      task.pendingAuthorHead !== pinned?.head)
  ) {
    return { kind: 'confirm-fix' };
  }
  const [first] = jobs;
  if (
    unstarted &&
    (unchanged || pinned.base !== pr.base) &&
    (!unchanged || !!task.fixingMergeConflict !== conflict || pr.mergeable == null) &&
    (facts.retainedReviewIsAcceptedPublication ||
      (!unchanged &&
        task.fixingMergeConflict &&
        !task.review &&
        (pr.mergeConflict === true || pr.mergeable == null))) &&
    task.state === 'fixing' &&
    jobs.length === 1 &&
    first.id === facts.admittingRepairId &&
    first.generation === task.generation &&
    first.role === 'author' &&
    first.kind === 'fix' &&
    first.status === 'running'
  )
    return waitingFix();
  const recovered = staleConflictPreparation(task);
  if (
    task.fixingMergeConflict &&
    (task.state === 'fixing' || (task.state === 'needs_input' && task.resumeState === 'fixing'))
  ) {
    if (!sameHead) return { kind: 'inspect-repair' };
    if (
      recovered &&
      enabled &&
      !jobs.length &&
      pr.draft === false &&
      pr.mergeable != null &&
      (task.reason === dirtyConflictCopy ? conflict : !unchanged)
    ) {
      return conflict
        ? { kind: 'repair', preparation: 'preserve-checkpoint' }
        : { kind: 'refresh' };
    }
    return { kind: 'continue-repair' };
  }

  if (report && sameHead && report.result.checkedHead === pr.head && !task.pendingFix) {
    const result = report.result;
    if (
      report.kind === 'fix' &&
      conflict &&
      result.status === 'incomplete' &&
      !result.question?.trim() &&
      !result.disputedCommentIds?.length &&
      task.authorWorktree &&
      task.snapshot?.status === 'published' &&
      hasReleasedReview(task)
    )
      return { kind: 'repair', preparation: 'checkpoint' };
    if (
      report.kind === 'review' &&
      task.ref.provider === 'github' &&
      task.review &&
      !task.partialReview &&
      sameRevision(task.review.revision, pinned) &&
      (result.status !== 'completed' || (conflict && !unchanged))
    ) {
      const empty =
        nativeReview?.status === 'draft' &&
        !nativeReview.comments.length &&
        nativeReview.body === `Review in progress.\n\n<!-- ${task.review.marker} -->`;
      if (empty)
        return conflict ? { kind: 'repair', preparation: 'retire-draft' } : { kind: 'continue' };
      return { kind: 'publish-findings' };
    }
  }
  if (report) return { kind: 'continue' };

  if (task.state === 'awaiting_publication' && (task.reviewFinished || task.partialReview)) {
    if (!sameHead || (nativeReview && !sameRevision(nativeReview.revision, pinned)))
      return { kind: 'refresh' };
    // A verified publication on this source head can accompany a repair even if the
    // target moved after publication. It cannot authorize merging the new revision.
    if (nativeReview?.status === 'published' && conflict)
      return { kind: 'repair', preparation: 'clean' };
    if (!unchanged && !task.partialReview) return { kind: 'refresh' };
    if (nativeReview?.status !== 'published') return { kind: 'publish-review' };
    if (enabled && pr.draft === false && pr.mergeable == null) return { kind: 'wait-mergeability' };
    if (nativeReview.comments.length) return { kind: 'fix-findings' };
    return task.reviewFinished ? { kind: 'finish' } : { kind: 'hold-incomplete' };
  }
  if (
    conflict &&
    task.state === 'reviewing' &&
    sameHead &&
    jobs.some(
      (j) => j.generation === task.generation && j.kind === 'review' && j.status === 'running',
    )
  )
    return { kind: 'finish-running-review' };
  if (
    (task.state === 'awaiting_merge' || task.state === 'complete') &&
    task.deferredWorkerInstructions?.length
  )
    return wait('Waiting for queued worker instructions');
  if (
    blocksIndependentReviewForConflict(task, pr, enabled) &&
    repairableStates.has(task.state) &&
    !jobs.length &&
    (!task.review || task.snapshot?.status === 'published')
  )
    return { kind: 'repair', preparation: 'clean' };

  if (!unchanged) {
    if (task.state === 'fixing' && sameHead) {
      if (
        jobs.some(
          (j) =>
            j.generation === task.generation &&
            j.kind === 'plan' &&
            task.reviewRecovery?.runId === (j.firstAttemptId ?? j.id),
        )
      )
        return { kind: 'check-plan-base' };
      if (jobs.some((j) => j.generation === task.generation && j.kind === 'fix'))
        return { kind: 'check-fix-base' };
    }
    return { kind: 'refresh' };
  }

  if (task.state === 'complete' || task.state === 'awaiting_merge') {
    if (!enabled || jobs.length)
      return wait('Waiting for automatic merge to be enabled and the task to be idle');
    if (pr.draft === true) return wait('Draft PR: mark it ready for review on GitHub');
    if (
      !task.reviewFinished ||
      !task.review ||
      !sameRevision(task.review.revision, pinned) ||
      task.snapshot?.status !== 'published' ||
      task.snapshot.comments.length ||
      !sameRevision(task.snapshot.revision, pinned) ||
      task.pendingFix ||
      (task.pendingAuthorHead && task.pendingAuthorHead !== pr.head) ||
      (task.kind === 'plan' && task.policy.planApproval === 'human' && !task.approvedAt)
    )
      return wait('Waiting for a completed review of this revision');
    if (pr.checks !== 'passing') return wait('Waiting for passing CI');
    if (pr.mergeable == null) return { kind: 'wait-mergeability' };
    if (pr.draft !== false || pr.mergeable !== true || conflict)
      return wait('Waiting for GitHub to allow this PR to merge');
    if (!nativeReview) return { kind: 'read-native-review' };
    if (
      nativeReview.status !== 'published' ||
      nativeReview.comments.length ||
      !sameRevision(nativeReview.revision, pinned)
    )
      return wait('Waiting for a published review with no outstanding findings');
    return { kind: 'merge' };
  }
  if (task.state === 'queued' || task.state === 'awaiting_review_checks')
    return needsReviewChecks(task, pr) ? { kind: 'check-review-ci' } : { kind: 'review' };
  return { kind: 'continue' };
}

export const feedbackRecheckReason =
  'Published findings changed. Independent review will check the current evidence.';

export const targetDivergenceRecheckReason =
  'The target branch history changed. Independent review will check the current evidence.';

export const conflictTimeoutRetryReason =
  'Continuing conflict resolution in the saved worker copy after a timeout';

export function unconfirmedFix(head: string, remote: string) {
  return `Submission of saved fix ${head} is unconfirmed; the PR still shows ${remote}. Inspect the outcome and resume to retry this exact commit.`;
}

export function needsFeedbackRecheck(task: Task, pr: PullRequest) {
  const revision = task.feedbackRecheck === true ? task.revision : task.feedbackRecheck;
  return revision?.head === pr.head && sameOpenTarget(task.pr, pr);
}

export function needsReviewChecks(task: Task, pr: PullRequest) {
  return (
    pr.state === 'open' &&
    task.policy.requireChecks &&
    !(task.checksWaivedAt && sameRevision(task.revision, pr)) &&
    pr.checks !== 'passing'
  );
}

export function completionGate(task: Task) {
  if (task.policy.requireChecks && !task.checksWaivedAt && task.pr?.checks !== 'passing')
    return {
      state: 'awaiting_checks' as const,
      reason:
        task.pr?.checks === 'missing'
          ? 'No CI results for this revision. Add checks or record a human waiver.'
          : `CI is ${task.pr?.checks} on the reviewed revision`,
    };
  if (task.kind === 'plan' && task.policy.planApproval === 'human' && !task.approvedAt)
    return {
      state: 'awaiting_plan_approval' as const,
      reason: 'Plan review is complete. Human approval is required before implementation.',
    };
}
