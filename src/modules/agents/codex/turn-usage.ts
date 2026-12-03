import { z } from 'zod';
import type { TurnUsage } from '../../../core/types.js';

const count = z.number().int().nonnegative();
const counts = z.object({
  inputTokens: count,
  cachedInputTokens: count,
  outputTokens: count,
  totalTokens: count,
});
const usage = z.object({
  total: counts,
  modelContextWindow: count.nullish(),
});
type Counts = z.infer<typeof counts>;

const zero: Counts = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };

export function parseUsage(value: unknown) {
  const parsed = usage.safeParse(value);
  if (!parsed.success) return;
  const { total, modelContextWindow } = parsed.data;
  // Codex fills the context window counter after an overflow, clearing the breakdown.
  // This changes the origin of the cumulative series.
  const contextFull =
    total.totalTokens > 0 &&
    total.totalTokens === modelContextWindow &&
    total.inputTokens === 0 &&
    total.cachedInputTokens === 0 &&
    total.outputTokens === 0;
  return { total, contextFull };
}

export type UsageSnapshot = NonNullable<ReturnType<typeof parseUsage>>;

export function trackUsage(
  threadId: string,
  turnId: string,
  startingUsage: UsageSnapshot | undefined,
  fresh: boolean,
  publish: (usage: TurnUsage) => void,
) {
  let baseline = fresh ? zero : startingUsage?.total;
  const coveredFromStart = baseline !== undefined;
  let latest = baseline;
  let snapshot: TurnUsage | undefined;
  let closed = false;
  return {
    observe({ total, contextFull }: UsageSnapshot) {
      if (closed) return;
      if (contextFull) {
        closed = true;
        return;
      }
      if (!baseline || !latest) {
        // A replay can be absent, and a rate limit update can re-emit the previous
        // turn's last sample under this turn ID. Only subsequent growth is known.
        baseline = latest = total;
        return;
      }
      if (
        total.totalTokens < latest.totalTokens ||
        total.inputTokens < latest.inputTokens ||
        total.cachedInputTokens < latest.cachedInputTokens ||
        total.outputTokens < latest.outputTokens
      )
        return;
      if (
        !(fresh && !snapshot) &&
        total.totalTokens === latest.totalTokens &&
        total.inputTokens === latest.inputTokens &&
        total.cachedInputTokens === latest.cachedInputTokens &&
        total.outputTokens === latest.outputTokens
      )
        return;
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
      publish(snapshot);
    },
    finish(completed: boolean) {
      if (!closed && completed && coveredFromStart && snapshot)
        publish({ ...snapshot, coverage: 'complete' });
      closed = true;
    },
  };
}
