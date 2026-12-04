import { z } from 'zod';
import type { TurnUsage } from '../../../core/types.js';

const count = z.number().int().nonnegative();
const counts = z.object({
  inputTokens: count,
  cachedInputTokens: count,
  outputTokens: count,
  totalTokens: count,
});
const lastCounts = counts.extend({
  reasoningOutputTokens: count.optional(),
  cacheWriteInputTokens: count.optional(),
});
const usage = z.object({
  total: counts,
  last: z.unknown().optional(),
  modelContextWindow: count.nullish(),
});
type Counts = z.infer<typeof counts>;

const zero: Counts = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };

export function parseUsage(value: unknown) {
  const parsed = usage.safeParse(value);
  if (!parsed.success) return;
  const { total, modelContextWindow } = parsed.data;
  const last = lastCounts.safeParse(parsed.data.last);
  // Codex fills the context window counter after an overflow, clearing the breakdown.
  // This changes the origin of the cumulative series.
  const contextFull =
    total.totalTokens > 0 &&
    total.totalTokens === modelContextWindow &&
    total.inputTokens === 0 &&
    total.cachedInputTokens === 0 &&
    total.outputTokens === 0;
  return {
    total,
    contextFull,
    last: last.success ? last.data : undefined,
    lastIsZero: last.success ? Object.values(last.data).every((count) => count === 0) : undefined,
  };
}

export type UsageSnapshot = NonNullable<ReturnType<typeof parseUsage>>;

const sameCounts = (a: Counts, b: Counts) =>
  a.totalTokens === b.totalTokens &&
  a.inputTokens === b.inputTokens &&
  a.cachedInputTokens === b.cachedInputTokens &&
  a.outputTokens === b.outputTokens;

export const countsRegressed = (received: Counts, previous: Counts) =>
  received.totalTokens < previous.totalTokens ||
  received.inputTokens < previous.inputTokens ||
  received.cachedInputTokens < previous.cachedInputTokens ||
  received.outputTokens < previous.outputTokens;

export function tightenUsageLimit(current: Counts | undefined, measured: Counts): Counts {
  if (!current) return measured;
  return {
    inputTokens: Math.min(current.inputTokens, measured.inputTokens),
    cachedInputTokens: Math.min(current.cachedInputTokens, measured.cachedInputTokens),
    outputTokens: Math.min(current.outputTokens, measured.outputTokens),
    totalTokens: Math.min(current.totalTokens, measured.totalTokens),
  };
}

interface UsageBoundaryTotals {
  latest: UsageSnapshot;
  first?: UsageSnapshot;
  reset?: Counts;
}

export interface UsageBoundary extends UsageBoundaryTotals {
  seen?: string[];
  increments?: UsageSnapshot[];
}

export interface UsageBaseline extends UsageBoundaryTotals {
  seen: Set<string>;
  increments: UsageIncrements;
}

const countsKey = (counts: Counts) =>
  JSON.stringify([
    counts.inputTokens,
    counts.cachedInputTokens,
    counts.outputTokens,
    counts.totalTokens,
  ]);

function previousCounts(sample: UsageSnapshot) {
  const { last, total } = sample;
  if (!last || sample.lastIsZero || countsRegressed(total, last)) return;
  return {
    inputTokens: total.inputTokens - last.inputTokens,
    cachedInputTokens: total.cachedInputTokens - last.cachedInputTokens,
    outputTokens: total.outputTokens - last.outputTokens,
    totalTokens: total.totalTokens - last.totalTokens,
  };
}

export function workBoundaryLimit(sample: UsageSnapshot, preceding: UsageSnapshot[]): Counts {
  // The preceding turn already reached this total. The last call reported
  // alongside the repeated total does not establish a new call by this turn.
  if (preceding.some((prior) => sameCounts(prior.total, sample.total))) return sample.total;
  return previousCounts(sample) ?? sample.total;
}

// Each valid total - last pair describes a step between absolute totals.
type UsageIncrements = Map<string, Map<string, UsageSnapshot>>;

function rememberIncrement(increments: UsageIncrements, sample: UsageSnapshot) {
  const previous = previousCounts(sample);
  if (!previous || sameCounts(previous, sample.total)) return;
  const key = countsKey(previous);
  const targets = increments.get(key) ?? new Map<string, UsageSnapshot>();
  targets.set(countsKey(sample.total), sample);
  increments.set(key, targets);
}

export function restoreUsageBoundary(boundary: UsageBoundary): UsageBaseline {
  const increments: UsageIncrements = new Map();
  for (const sample of boundary.increments ?? []) rememberIncrement(increments, sample);
  rememberIncrement(increments, boundary.latest);
  if (boundary.first) rememberIncrement(increments, boundary.first);
  return {
    latest: boundary.latest,
    first: boundary.first,
    reset: boundary.reset,
    seen: new Set(boundary.seen),
    increments,
  };
}

export function serializeUsageBoundary(baseline: UsageBaseline): UsageBoundary {
  const increments: UsageSnapshot[] = [];
  for (const targets of baseline.increments.values()) {
    for (const sample of targets.values()) increments.push(sample);
  }
  return {
    latest: baseline.latest,
    first: baseline.first,
    reset: baseline.reset,
    seen: [...baseline.seen],
    increments,
  };
}

function linkedUsage(increments: UsageIncrements, reset: Counts) {
  const pending = [countsKey(reset)];
  const visited = new Set(pending);
  let latest: UsageSnapshot | undefined;
  for (const key of pending) {
    for (const [next, sample] of increments.get(key) ?? []) {
      if (visited.has(next)) continue;
      visited.add(next);
      pending.push(next);
      if (!latest || !countsRegressed(sample.total, latest.total)) latest = sample;
    }
  }
  return latest;
}

interface UsageInterval {
  start: Counts;
  end: Counts;
}

function measuredGrowth(
  points: Map<string, Counts>,
  increments: UsageIncrements,
  forward?: UsageInterval,
): Counts | undefined {
  const intervals = forward ? [forward] : [];
  for (const [key, targets] of increments) {
    const start = points.get(key);
    if (!start) continue;
    for (const sample of targets.values()) intervals.push({ start, end: sample.total });
  }
  intervals.sort(
    (a, b) =>
      a.start.totalTokens - b.start.totalTokens ||
      a.start.inputTokens - b.start.inputTokens ||
      a.start.cachedInputTokens - b.start.cachedInputTokens ||
      a.start.outputTokens - b.start.outputTokens,
  );
  const disjoint: UsageInterval[] = [];
  for (const interval of intervals) {
    const previous = disjoint.at(-1);
    if (!previous || !countsRegressed(interval.start, previous.end)) disjoint.push(interval);
    else if (
      !countsRegressed(interval.start, previous.start) &&
      !countsRegressed(interval.end, previous.end)
    )
      previous.end = interval.end;
  }
  if (!disjoint.length) return;
  const result = { ...zero };
  for (const { start, end } of disjoint) {
    result.inputTokens += end.inputTokens - start.inputTokens;
    result.cachedInputTokens += end.cachedInputTokens - start.cachedInputTokens;
    result.outputTokens += end.outputTokens - start.outputTokens;
    result.totalTokens += end.totalTokens - start.totalTokens;
  }
  return result;
}

export function ambiguousWindowBoundary(
  baseline: UsageBaseline,
  confirmed: UsageBoundary | undefined,
  candidates: UsageSnapshot[],
  limit: Counts,
) {
  const reset = baseline.reset;
  if (!reset || (confirmed?.reset && sameCounts(reset, confirmed.reset))) return false;
  const linked = linkedUsage(baseline.increments, reset);
  return candidates.some(
    (sample) =>
      !sample.contextFull &&
      sample.total.totalTokens > reset.totalTokens &&
      !countsRegressed(limit, sample.total) &&
      (!linked || countsRegressed(linked.total, sample.total)),
  );
}

export function advanceUsageBaseline(
  previous: UsageBaseline | undefined,
  received: UsageSnapshot,
): UsageBaseline {
  const seen = previous?.seen ?? new Set<string>();
  const increments = previous?.increments ?? new Map();
  if (received.contextFull) {
    // Codex assigns the window size on overflow, even if the old total was higher.
    // Replaying the same reset must not discard growth since it was observed.
    if (previous?.reset && sameCounts(received.total, previous.reset)) return previous;
    const latest = linkedUsage(increments, received.total) ?? received;
    return { latest, reset: received.total, seen, increments };
  }
  rememberIncrement(increments, received);
  const key = countsKey(received.total);
  const repeated = seen.has(key);
  seen.add(key);
  let latest = received;
  if (
    previous &&
    ((repeated && !sameCounts(received.total, previous.latest.total)) ||
      countsRegressed(received.total, previous.latest.total))
  )
    latest = previous.latest;
  // An older sample may connect two observations from the current series.
  const linked = previous?.reset && linkedUsage(increments, previous.reset);
  if (
    linked &&
    !sameCounts(linked.total, latest.total) &&
    !countsRegressed(linked.total, latest.total)
  )
    latest = linked;
  if (previous?.latest === latest) return previous;
  return { latest, first: previous?.first ?? received, reset: previous?.reset, seen, increments };
}

export function trackUsage(
  threadId: string,
  turnId: string,
  boundary: UsageBoundary | undefined,
  fresh: boolean,
  useStartingTotal = true,
) {
  const startingUsage = boundary && restoreUsageBoundary(boundary);
  const startingTotal = useStartingTotal ? startingUsage?.latest : undefined;
  let baseline = fresh ? zero : startingTotal?.total;
  let coveredFromStart = baseline !== undefined;
  let latest = startingTotal;
  let inheritedReset = startingUsage?.reset;
  let firstMeasured: UsageSnapshot | undefined;
  let snapshot: TurnUsage | undefined;
  let closed = false;
  let crossedReset = false;
  const measured = new Set<string>();
  const workPoints = new Map<string, Counts>();
  const workIncrements: UsageIncrements = new Map();
  const increments = startingUsage?.increments ?? new Map();
  const record = (counts: Counts): TurnUsage | undefined => {
    if (snapshot && (counts.totalTokens < snapshot.totalTokens || sameCounts(counts, snapshot)))
      return;
    snapshot = { threadId, turnId, ...counts, coverage: 'partial' };
    return snapshot;
  };
  return {
    observe(received: UsageSnapshot): TurnUsage | undefined {
      if (closed) return;
      const { total, contextFull, lastIsZero } = received;
      if (contextFull) {
        // A resumed turn can replay a reset before emitting any measured usage.
        // Without a baseline, anchor on the first measured total.
        if (inheritedReset && sameCounts(total, inheritedReset)) return;
        const linked = linkedUsage(increments, total);
        if (!linked || !latest || !sameCounts(linked.total, latest.total)) {
          crossedReset ||= firstMeasured !== undefined;
          coveredFromStart = false;
          baseline = undefined;
          latest = undefined;
          firstMeasured = undefined;
          workPoints.clear();
          workIncrements.clear();
        }
        inheritedReset = total;
        return;
      }
      rememberIncrement(increments, received);
      const key = countsKey(total);
      const replayedWorkPoint = inheritedReset && measured.has(key) && !workPoints.has(key);
      const stale =
        inheritedReset &&
        ((measured.has(key) && (!latest || !sameCounts(total, latest.total))) ||
          (startingUsage?.seen.has(key) && !sameCounts(total, startingUsage.latest.total)));
      if (!stale) measured.add(key);
      const measuredZero = lastIsZero === true && latest?.lastIsZero === false;
      if (!coveredFromStart) {
        // A shared absolute total is still an observed endpoint of this turn.
        // A last-call edge requires both endpoints in this segment of the turn.
        if (replayedWorkPoint) return;
        workPoints.set(key, total);
        rememberIncrement(workIncrements, received);
        if (!stale && (!latest || !countsRegressed(total, latest.total))) {
          baseline ??= total;
          firstMeasured ??= received;
          latest = received;
        }
        const forward =
          baseline && latest && !sameCounts(baseline, latest.total)
            ? { start: baseline, end: latest.total }
            : undefined;
        const growth = measuredGrowth(workPoints, workIncrements, forward);
        if (growth) return record(growth);
        if (!stale && measuredZero && !snapshot) return record(zero);
        return;
      }
      if (stale || !baseline) return;
      const previousTotal = latest?.total ?? baseline;
      if (countsRegressed(total, previousTotal)) return;
      latest = received;
      if (sameCounts(total, previousTotal) && (snapshot || !(fresh || measuredZero))) return;
      firstMeasured ??= received;
      return record({
        inputTokens: total.inputTokens - baseline.inputTokens,
        cachedInputTokens: total.cachedInputTokens - baseline.cachedInputTokens,
        outputTokens: total.outputTokens - baseline.outputTokens,
        totalTokens: total.totalTokens - baseline.totalTokens,
      });
    },
    crossedReset: () => crossedReset,
    boundary(): UsageBoundary | undefined {
      if (firstMeasured && latest)
        return serializeUsageBoundary({
          latest,
          first: firstMeasured,
          reset: inheritedReset,
          seen: new Set([...(startingUsage?.seen ?? []), ...measured]),
          increments,
        });
    },
    finish(completed: boolean): TurnUsage | undefined {
      const final =
        !closed && completed && coveredFromStart && snapshot
          ? { ...snapshot, coverage: 'complete' as const }
          : undefined;
      closed = true;
      return final;
    },
  };
}
