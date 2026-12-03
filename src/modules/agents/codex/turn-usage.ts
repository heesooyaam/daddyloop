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
  last: z.unknown(),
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

export interface UsageBaseline {
  latest: UsageSnapshot;
  first?: UsageSnapshot;
  reset?: Counts;
  seen?: Set<string>;
}

const countsKey = (counts: Counts) =>
  JSON.stringify([
    counts.inputTokens,
    counts.cachedInputTokens,
    counts.outputTokens,
    counts.totalTokens,
  ]);

function followsReset(sample: UsageSnapshot | undefined, reset: Counts) {
  const last = sample?.last;
  return (
    sample &&
    last &&
    sample.total.inputTokens - last.inputTokens === reset.inputTokens &&
    sample.total.cachedInputTokens - last.cachedInputTokens === reset.cachedInputTokens &&
    sample.total.outputTokens - last.outputTokens === reset.outputTokens &&
    sample.total.totalTokens - last.totalTokens === reset.totalTokens
  );
}

export function advanceUsageBaseline(
  previous: UsageBaseline | undefined,
  received: UsageSnapshot,
): UsageBaseline {
  const seen = previous?.seen ?? new Set<string>();
  if (received.contextFull) {
    // Codex assigns the window size on overflow, even if the old total was higher.
    // Replaying the same reset must not discard growth since it was observed.
    if (previous?.reset && sameCounts(received.total, previous.reset)) return previous;
    if (previous && followsReset(previous.first ?? previous.latest, received.total))
      return { ...previous, reset: received.total, seen };
    return { latest: received, reset: received.total, seen };
  }
  const key = countsKey(received.total);
  if (previous && seen.has(key) && !sameCounts(received.total, previous.latest.total))
    return previous;
  seen.add(key);
  if (previous && countsRegressed(received.total, previous.latest.total)) return previous;
  return { latest: received, first: previous?.first ?? received, reset: previous?.reset, seen };
}

export function trackUsage(
  threadId: string,
  turnId: string,
  startingUsage: UsageBaseline | undefined,
  fresh: boolean,
) {
  let baseline = fresh ? zero : startingUsage?.latest.total;
  let coveredFromStart = baseline !== undefined;
  let latest = startingUsage?.latest;
  let inheritedReset = startingUsage?.reset;
  let firstMeasured: UsageSnapshot | undefined;
  let snapshot: TurnUsage | undefined;
  let closed = false;
  const measured = new Set<string>();
  return {
    observe(received: UsageSnapshot): TurnUsage | undefined {
      if (closed) return;
      const { total, contextFull, lastIsZero } = received;
      if (contextFull) {
        // A resumed turn can replay a reset before emitting any measured usage.
        // Without a baseline, anchor on the first measured total.
        if (inheritedReset && sameCounts(total, inheritedReset)) return;
        if (
          !followsReset(firstMeasured, total) &&
          !followsReset(startingUsage?.first, total) &&
          !followsReset(latest, total)
        ) {
          coveredFromStart = false;
          baseline = undefined;
          latest = undefined;
          firstMeasured = undefined;
        }
        inheritedReset = total;
        return;
      }
      const key = countsKey(total);
      if (inheritedReset) {
        if (measured.has(key) && (!latest || !sameCounts(total, latest.total))) return;
        if (startingUsage?.seen?.has(key) && !sameCounts(total, startingUsage.latest.total)) return;
      }
      measured.add(key);
      if (!baseline) {
        // A replay can be absent, and a rate limit update can re-emit the previous
        // turn's last sample under this turn ID. Compare against later samples to establish usage.
        baseline = total;
        latest = firstMeasured = received;
        return;
      }
      const previousTotal = latest?.total ?? baseline;
      if (countsRegressed(total, previousTotal)) return;
      const measuredZero = lastIsZero === true && latest?.lastIsZero === false;
      latest = received;
      if (sameCounts(total, previousTotal) && (snapshot || !(fresh || measuredZero))) return;
      firstMeasured ??= received;
      const observed: TurnUsage = {
        threadId,
        turnId,
        inputTokens: total.inputTokens - baseline.inputTokens,
        cachedInputTokens: total.cachedInputTokens - baseline.cachedInputTokens,
        outputTokens: total.outputTokens - baseline.outputTokens,
        totalTokens: total.totalTokens - baseline.totalTokens,
        coverage: 'partial',
      };
      if (snapshot && observed.totalTokens < snapshot.totalTokens) return;
      snapshot = observed;
      return snapshot;
    },
    boundary(): UsageBaseline | undefined {
      if (firstMeasured && latest) return { latest, first: firstMeasured, reset: inheritedReset };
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
