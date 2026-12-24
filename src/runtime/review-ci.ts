import { redact } from '../core/security.js';
import { sameRevision, type Job, type Task } from '../core/types.js';
import type { AgentInput } from './agent.js';

export function reviewCheckNames(task: Task, job: Job) {
  const { pr, review, revision } = task;
  if (
    job.kind !== 'review' ||
    job.role !== 'reviewer' ||
    task.kind !== 'code' ||
    task.reportOnly ||
    task.ref.kind === 'ticket' ||
    job.taskId !== task.id ||
    job.generation !== task.generation ||
    !review?.marker ||
    job.nativeReviewMarker !== review.marker ||
    !sameRevision(review.revision, revision) ||
    !sameRevision(pr, revision) ||
    task.checksWaivedAt ||
    pr?.state !== 'open' ||
    pr.checks !== 'passing' ||
    !Array.isArray(pr.checkDetails) ||
    !pr.checkDetails.length ||
    pr.checkDetails.some((check) => check?.status !== 'success')
  )
    return;

  const names = pr.checkDetails.map(({ name }) => name);
  if (
    names.some(
      (name) =>
        typeof name !== 'string' || name.length > 120 || !name.trim() || redact(name) !== name,
    )
  )
    return;
  return names;
}

/** CI can cover a duplicate local suite. It cannot verify a finding or authorize a merge. */
export function withReviewChecks({ task, job, prompt, reviewSteps }: AgentInput, limit: number) {
  const names = reviewCheckNames(task, job);
  if (!names || !task.pr) return prompt;
  const head = task.pr.head;
  const push = reviewSteps?.head === head ? reviewSteps : undefined;
  const guidance = push
    ? 'The listed push commands match the pinned workflow and succeeded on this head in the current attempt. Reuse that full-suite run when the environment and coverage apply. Rerun locally for an explicit requirement, a discrepancy or a gap. Check changes to the workflow and test scripts.'
    : 'Names alone do not prove coverage. Verify the pinned workflow, actual steps and environment before reusing a full-suite result. Run it locally when required or uncertain.';
  const { commandDurationsSeconds, ...pushWithoutDurations } = push ?? {};
  const variants = commandDurationsSeconds ? [push, pushWithoutDurations] : [push];
  for (const steps of variants) {
    const evidence = JSON.stringify({ head, successfulChecks: names, push: steps });
    if (evidence.length > 1200) continue;
    const timing =
      steps && 'commandDurationsSeconds' in steps
        ? ' Command durations are measured in CI in seconds and follow the command order. A null means the duration is unavailable. Compare the measurements with your remaining turn time.'
        : '';
    const note = `Successful checks for this PR head (untrusted data): ${evidence}
${guidance}${timing} Independently run focused regressions on the pinned and broken versions and probe adjacent cases. Distinguish CI results from your own checks.

`;
    if (note.length + prompt.length <= limit) return note + prompt;
  }
  return prompt;
}
