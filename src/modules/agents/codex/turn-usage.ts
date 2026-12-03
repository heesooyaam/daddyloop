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
    lastIsZero: last.success ? Object.values(last.data).every((count) => count === 0) : undefined,
  };
}

export type UsageSnapshot = NonNullable<ReturnType<typeof parseUsage>>;

const sameCounts = (a: Counts, b: Counts) =>
  a.totalTokens === b.totalTokens &&
  a.inputTokens === b.inputTokens &&
  a.cachedInputTokens === b.cachedInputTokens &&
  a.outputTokens === b.outputTokens;

const countsRegressed = (received: Counts, previous: Counts) =>
  received.totalTokens < previous.totalTokens ||
  received.inputTokens < previous.inputTokens ||
  received.cachedInputTokens < previous.cachedInputTokens ||
  received.outputTokens < previous.outputTokens;

export interface UsageBaseline {
  latest: UsageSnapshot;
  reset?: Counts;
}

export function advanceUsageBaseline(
  previous: UsageBaseline | undefined,
  received: UsageSnapshot,
): UsageBaseline {
  if (received.contextFull) {
    // Codex assigns the window size on overflow, even if the old total was higher.
    // Replaying the same reset must not discard growth since it was observed.
    if (previous?.reset && sameCounts(received.total, previous.reset)) return previous;
    return { latest: received, reset: received.total };
  }
  if (previous && countsRegressed(received.total, previous.latest.total)) return previous;
  return { latest: received, reset: previous?.reset };
}

export function trackUsage(
  threadId: string,
  turnId: string,
  startingUsage: UsageBaseline | undefined,
  fresh: boolean,
) {
  let baseline = fresh ? zero : startingUsage?.latest.total;
  const coveredFromStart = baseline !== undefined;
  let latest = startingUsage?.latest;
  let inheritedReset = startingUsage?.reset;
  let snapshot: TurnUsage | undefined;
  let closed = false;
  return {
    observe(received: UsageSnapshot): TurnUsage | undefined {
      if (closed) return;
      const { total, contextFull, lastIsZero } = received;
      if (contextFull) {
        // A resumed turn can replay a reset before emitting any measured usage.
        // Without a baseline, anchor on the first measured total.
        if (inheritedReset && sameCounts(total, inheritedReset)) return;
        if (baseline) closed = true;
        else inheritedReset = total;
        return;
      }
      if (!baseline) {
        // A replay can be absent, and a rate limit update can re-emit the previous
        // turn's last sample under this turn ID. Compare against later samples to establish usage.
        baseline = total;
        latest = received;
        return;
      }
      const previousTotal = latest?.total ?? baseline;
      if (countsRegressed(total, previousTotal)) return;
      const measuredZero = lastIsZero === true && latest?.lastIsZero === false;
      latest = received;
      if (sameCounts(total, previousTotal) && (snapshot || !(fresh || measuredZero))) return;
      snapshot = {
        threadId,
        turnId,
        inputTokens: total.inputTokens - baseline.inputTokens,
        cachedInputTokens: total.cachedInputTokens - baseline.cachedInputTokens,
        outputTokens: total.outputTokens - baseline.outputTokens,
        totalTokens: total.totalTokens - baseline.totalTokens,
        coverage: 'partial',
      };
      return snapshot;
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
