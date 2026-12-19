import { createHash } from 'node:crypto';
import { z } from 'zod';
import { findingVersion } from './review-decisions.js';
import type { Store } from './store.js';
import { AppError, type Job, type ReviewSnapshot, type Task } from './types.js';

export const coverageQuery = z
  .object({
    verifiedCommentIds: z.array(z.string()).optional(),
    offset: z.number().int().nonnegative().optional(),
  })
  .strict();

export const coverageTool = {
  name: 'check_review_coverage',
  description:
    'Preview coverage of the published findings pinned to this run. Pass the native IDs you independently verified as verifiedCommentIds. Each missing entry is [publication, comment, id] for read_published_review. A null ID requires reading that comment. Repeat with the same IDs and nextOffset as offset until null. This check records no decisions and grants no approval.',
  inputSchema: z.toJSONSchema(coverageQuery, { target: 'draft-7' }),
};

// Use exactly the same decision and version rules for the prompt, preview and final gate.
export function reviewCoverage(
  store: Store,
  task: Task,
  evidence: ReviewSnapshot[],
  verified: ReadonlySet<string> = new Set(),
) {
  const pinned = store.verifiedDecisionsOnRevision(task);
  const settled = new Map<string, Set<string>>();
  for (const decision of store.decisions(task.id)) {
    const { commentId, commentVersion, outcome } = decision;
    if (!commentId || !commentVersion) continue;
    if (
      !['withdrawn', 'deferred', 'rejected'].includes(outcome) &&
      !(outcome === 'verified' && pinned.has(decision.id))
    )
      continue;
    const versions = settled.get(commentId) ?? new Set<string>();
    versions.add(commentVersion);
    settled.set(commentId, versions);
  }
  const all = new Set<string>();
  const required = new Set<string>();
  const missing = new Map<string, [number, number]>();
  evidence.forEach((snapshot, publication) => {
    if (snapshot.status !== 'published') return;
    snapshot.comments.forEach((comment, index) => {
      all.add(comment.id);
      if (settled.get(comment.id)?.has(findingVersion(comment))) return;
      required.add(comment.id);
      if (!verified.has(comment.id)) missing.set(comment.id, [publication, index]);
    });
  });
  return { total: all.size, required, missing };
}

type Coverage = ReturnType<typeof reviewCoverage>;

export function coveragePage({ total, missing }: Coverage, offset = 0) {
  if (offset > missing.size)
    throw new AppError('invalid_review_offset', 'The coverage offset is out of range', 400);
  const rows: [number, number, string | null][] = [];
  let bytes = 0;
  for (const [id, location] of [...missing].slice(offset)) {
    const row: [number, number, string | null] = [
      ...location,
      Buffer.byteLength(JSON.stringify(id)) > 1024 ? null : id,
    ];
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > 3800) break;
    rows.push(row);
  }
  const next = offset + rows.length;
  return {
    total,
    missingCount: missing.size,
    missing: rows,
    nextOffset: next < missing.size ? next : null,
  };
}

export function checkReviewCoverage(
  store: Store,
  task: Task,
  evidence: ReviewSnapshot[],
  input: unknown,
) {
  const { verifiedCommentIds, offset } = coverageQuery.parse(input);
  return coveragePage(reviewCoverage(store, task, evidence, new Set(verifiedCommentIds)), offset);
}

const incomplete = 'Reviewer has not verified all previously published findings';

function scope(task: Task) {
  const { ref, generation, contextVersion, revision, review, pr } = task;
  return JSON.stringify([
    ref.url,
    generation,
    contextVersion,
    revision,
    pr?.branch,
    pr?.targetBranch,
    pr?.mergeCommit,
    review?.id,
    review?.marker,
  ]);
}

export function requiredDigest(coverage: Coverage) {
  return createHash('sha256')
    .update(JSON.stringify([...coverage.required].sort()))
    .digest('hex');
}

interface Gap {
  scope: string;
  digest: string;
  required: string;
  reason: string;
  missingCount: number;
  examples: string[];
  repeated: boolean;
}

// Keep diagnostics outside the decision log. A partial list never becomes evidence.
export function recordCoverageGap(store: Store, task: Task, job: Job, coverage: Coverage) {
  const ids = [...coverage.missing.keys()].sort();
  const examples = ids.filter((id) => /^[\w.-]{1,64}$/.test(id)).slice(0, 8);
  const required = requiredDigest(coverage);
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        scope(task),
        job.kind,
        required,
        ids,
        Object.entries(job.findingVersions ?? {}).sort(),
        Object.entries(job.mergeFindingVersions ?? {}).sort(),
      ]),
    )
    .digest('hex');
  const repeated = !!store.db
    .prepare(
      "SELECT 1 FROM events WHERE task_id=? AND type='review.coverage_missing' AND json_extract(data,'$.digest')=? LIMIT 1",
    )
    .get(task.id, digest);
  const reason = `${incomplete}. Missing ${ids.length} of ${coverage.total}. IDs ${examples.join(', ')}${examples.length < ids.length ? ' …' : ''}`;
  store.event(
    task.id,
    'review.coverage_missing',
    {
      scope: scope(task),
      digest,
      required,
      reason,
      missingCount: ids.length,
      examples,
      repeated,
    } satisfies Gap,
    job.id,
  );
  return reason;
}

export function latestCoverageGap(store: Store, task: Task) {
  if (task.state !== 'needs_input' || !task.reason.startsWith(incomplete)) return;
  const row = store.db
    .prepare(
      "SELECT data,run_id FROM events WHERE task_id=? AND type='review.coverage_missing' ORDER BY id DESC LIMIT 1",
    )
    .get(task.id);
  if (!row) return;
  const gap = JSON.parse(String(row.data)) as Gap;
  if (gap.scope !== scope(task) || gap.reason !== task.reason) return;
  return { ...gap, runId: String(row.run_id) };
}

export function coverageBlocker(store: Store, task: Task) {
  const gap = latestCoverageGap(store, task);
  if (!gap) return;
  return {
    reason: gap.reason,
    head: task.revision?.head,
    missingCount: gap.missingCount,
    missingCommentIds: gap.examples,
    repeated: gap.repeated,
    runId: gap.runId,
  };
}
