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
    lastIsZero: last.success && Object.values(last.data).every((count) => count === 0),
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

export function mostAdvancedUsage(previous: UsageSnapshot | undefined, received: UsageSnapshot) {
  // Both sources describe a cumulative total at the start of the work turn.
  // Delivery order can differ from the order in which the counter advanced.
  if (!previous) return received;
  if (received.contextFull || previous.contextFull)
    return received.total.totalTokens >= previous.total.totalTokens ? received : previous;
  return countsRegressed(received.total, previous.total) ? previous : received;
}

export function trackUsage(
  threadId: string,
  turnId: string,
  startingUsage: UsageSnapshot | undefined,
  fresh: boolean,
) {
  let baseline = fresh ? zero : startingUsage?.total;
  const coveredFromStart = baseline !== undefined;
  let latest = baseline;
  let snapshot: TurnUsage | undefined;
  let closed = false;
  return {
    observe({ total, contextFull, lastIsZero }: UsageSnapshot): TurnUsage | undefined {
      if (closed) return;
      if (contextFull) {
        // A subsequent turn may re-emit the full-window total that it inherited.
        if (!startingUsage?.contextFull || !sameCounts(total, startingUsage.total)) closed = true;
        return;
      }
      if (!baseline || !latest) {
        // A replay can be absent, and a rate limit update can re-emit the previous
        // turn's last sample under this turn ID. Only subsequent growth is known.
        baseline = latest = total;
        return;
      }
      if (countsRegressed(total, latest)) return;
      if (sameCounts(total, latest)) {
        const measuredZero = lastIsZero && startingUsage && !startingUsage.lastIsZero;
        if (snapshot || !(fresh || measuredZero)) return;
      }
      latest = total;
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
