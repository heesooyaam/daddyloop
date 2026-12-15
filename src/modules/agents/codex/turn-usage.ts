import { z } from 'zod';
import type { RunTurnUsage, TurnUsage } from '../../../core/types.js';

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

export const sameCounts = (a: Counts, b: Counts) =>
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
  seriesStart?: Counts;
}

export interface UsageBoundary extends UsageBoundaryTotals {
  seen?: string[];
  increments?: UsageSnapshot[];
  pointReports?: UsageSnapshot[];
  turnEvidence?: { points: string[]; calls: UsageSnapshot[] };
}

export interface UsageBaseline extends UsageBoundaryTotals {
  seen: Set<string>;
  increments: UsageIncrements;
  pointReports: Map<string, UsageSnapshot>;
  turnEvidence?: UsageBoundary['turnEvidence'];
}

export const countsKey = (counts: Counts) =>
  JSON.stringify([
    counts.inputTokens,
    counts.cachedInputTokens,
    counts.outputTokens,
    counts.totalTokens,
  ]);

function subtractCounts(total: Counts, start: Counts): Counts {
  return {
    inputTokens: total.inputTokens - start.inputTokens,
    cachedInputTokens: total.cachedInputTokens - start.cachedInputTokens,
    outputTokens: total.outputTokens - start.outputTokens,
    totalTokens: total.totalTokens - start.totalTokens,
  };
}

function previousCounts(sample: UsageSnapshot) {
  const { last, total } = sample;
  if (!last || sample.lastIsZero || countsRegressed(total, last)) return;
  return subtractCounts(total, last);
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

function pointReportKey(sample: UsageSnapshot) {
  return JSON.stringify([
    countsKey(sample.total),
    sample.last && countsKey(sample.last),
    sample.lastIsZero,
  ]);
}

function rememberPointReport(reports: Map<string, UsageSnapshot>, sample: UsageSnapshot) {
  if (!sample.contextFull && !previousCounts(sample)) reports.set(pointReportKey(sample), sample);
}

export function restoreUsageBoundary(boundary: UsageBoundary): UsageBaseline {
  const increments: UsageIncrements = new Map();
  for (const sample of boundary.increments ?? []) rememberIncrement(increments, sample);
  rememberIncrement(increments, boundary.latest);
  if (boundary.first) rememberIncrement(increments, boundary.first);
  const pointReports = new Map<string, UsageSnapshot>();
  for (const sample of boundary.pointReports ?? []) rememberPointReport(pointReports, sample);
  rememberPointReport(pointReports, boundary.latest);
  if (boundary.first) rememberPointReport(pointReports, boundary.first);
  return {
    latest: boundary.latest,
    first: boundary.first,
    reset: boundary.reset,
    seriesStart: boundary.seriesStart,
    turnEvidence: boundary.turnEvidence,
    seen: new Set(boundary.seen),
    increments,
    pointReports,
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
    seriesStart: baseline.seriesStart,
    turnEvidence: baseline.turnEvidence,
    seen: [...baseline.seen],
    increments,
    pointReports: [...baseline.pointReports.values()],
  };
}

function reachableUsage(increments: UsageIncrements, roots: Iterable<string>) {
  const pending = [...roots];
  const visited = new Set(pending);
  const reached = new Map<string, UsageSnapshot>();
  for (const key of pending) {
    for (const [next, sample] of increments.get(key) ?? []) {
      if (visited.has(next)) continue;
      visited.add(next);
      pending.push(next);
      reached.set(next, sample);
    }
  }
  return reached;
}

function linkedUsage(increments: UsageIncrements, reset: Counts) {
  let latest: UsageSnapshot | undefined;
  for (const sample of reachableUsage(increments, [countsKey(reset)]).values()) {
    if (!latest || !countsRegressed(sample.total, latest.total)) latest = sample;
  }
  return latest;
}

interface UsageInterval {
  start: Counts;
  end: Counts;
  modelCall?: true;
  component?: string;
}

interface ResetEvidence {
  marker: Counts;
  start?: Counts;
  points: Map<string, Counts>;
  zeroReports: Set<string>;
  increments: UsageIncrements;
  forward: UsageInterval[];
  afterMarker: Map<string, Counts>;
  before: Set<string>;
  end?: UsageSnapshot;
}

// A last-call edge proves membership in a series in either direction.
function pointsBeforeReset(
  marker: Counts,
  oldPoints: ReadonlyMap<string, Counts>,
  increments: UsageIncrements,
  observed: Map<string, UsageSnapshot>,
  after: Map<string, UsageSnapshot>,
) {
  const before = new Set([...oldPoints.keys()].filter((key) => !after.has(key)));
  const newSeries = [...after.values()];
  const newCalls = newSeries.flatMap((sample) => {
    const start = previousCounts(sample);
    return start && (sameCounts(start, marker) || after.has(countsKey(start)))
      ? [{ start, end: sample.total }]
      : [];
  });
  // An observed call boundary must fit the chain and stay outside the
  // interior of every call confirmed in that series.
  const excludesNewSeries = (point: Counts) =>
    countsRegressed(point, marker) ||
    newSeries.some(({ total }) => countsRegressed(point, total) && countsRegressed(total, point)) ||
    newCalls.some(
      ({ start, end }) =>
        !sameCounts(point, start) &&
        !sameCounts(point, end) &&
        !countsRegressed(point, start) &&
        !countsRegressed(end, point),
    );
  for (const [key, sample] of observed) {
    if (!after.has(key) && excludesNewSeries(sample.total)) before.add(key);
  }
  const neighbors = new Map<string, Set<string>>();
  const connect = (from: string, to: string) => {
    const points = neighbors.get(from) ?? new Set<string>();
    points.add(to);
    neighbors.set(from, points);
  };
  for (const [from, targets] of increments) {
    if (after.has(from)) continue;
    for (const [to, sample] of targets) {
      if (!observed.has(to) || after.has(to)) continue;
      const previous = previousCounts(sample);
      if (previous && excludesNewSeries(previous)) before.add(to);
      if (!observed.has(from) && !oldPoints.has(from)) continue;
      connect(from, to);
      connect(to, from);
    }
  }
  const pending = [...before];
  for (const key of pending) {
    for (const neighbor of neighbors.get(key) ?? []) {
      if (before.has(neighbor)) continue;
      before.add(neighbor);
      pending.push(neighbor);
    }
  }
  return before;
}

function compareCounts(a: Counts, b: Counts) {
  return (
    a.totalTokens - b.totalTokens ||
    a.inputTokens - b.inputTokens ||
    a.cachedInputTokens - b.cachedInputTokens ||
    a.outputTokens - b.outputTokens
  );
}

function separatedOnCounter(
  leftStart: number,
  leftEnd: number,
  rightStart: number,
  rightEnd: number,
) {
  return (
    leftEnd < rightStart || (leftEnd === rightStart && leftStart < leftEnd && rightStart < rightEnd)
  );
}

function endsBefore(left: UsageInterval, right: UsageInterval) {
  return (
    separatedOnCounter(
      left.start.totalTokens,
      left.end.totalTokens,
      right.start.totalTokens,
      right.end.totalTokens,
    ) ||
    separatedOnCounter(
      left.start.inputTokens,
      left.end.inputTokens,
      right.start.inputTokens,
      right.end.inputTokens,
    ) ||
    separatedOnCounter(
      left.start.cachedInputTokens,
      left.end.cachedInputTokens,
      right.start.cachedInputTokens,
      right.end.cachedInputTokens,
    ) ||
    separatedOnCounter(
      left.start.outputTokens,
      left.end.outputTokens,
      right.start.outputTokens,
      right.end.outputTokens,
    ) ||
    !countsRegressed(right.start, left.end)
  );
}

function terminalUsage(
  increments: UsageIncrements,
  root: string,
  reached: Map<string, UsageSnapshot>,
) {
  const arrivals = new Map<string, number>();
  for (const key of increments.get(root)?.keys() ?? []) arrivals.set(key, 1);
  let terminal: UsageSnapshot | undefined;
  const ordered = [...reached].sort(([, a], [, b]) => compareCounts(a.total, b.total));
  for (const [key, sample] of ordered) {
    const next = increments.get(key);
    // Each observed transition can extend one path. Sharing a total does
    // not make a single continuation evidence for every arriving path.
    if ((arrivals.get(key) ?? 0) > (next?.size ?? 0)) {
      if (terminal) return;
      terminal = sample;
    }
    for (const target of next?.keys() ?? []) arrivals.set(target, (arrivals.get(target) ?? 0) + 1);
  }
  return terminal;
}

function legacyTurnCalls(
  history: UsageIncrements,
  first: UsageSnapshot | undefined,
  latest: UsageSnapshot,
  reported: UsageSnapshot[],
): UsageIncrements {
  const calls: UsageIncrements = new Map();
  rememberIncrement(calls, latest);
  if (!first) return calls;
  rememberIncrement(calls, first);

  // The legacy checkpoint pins the first and last reports. Reports repeated
  // by its turn are evidence for the intervening path even if they do not
  // increase the saved total.
  const repeated: UsageIncrements = new Map();
  for (const sample of reported) {
    const previous = previousCounts(sample);
    if (previous && history.get(countsKey(previous))?.has(countsKey(sample.total)))
      rememberIncrement(repeated, sample);
  }

  const beforeLast = previousCounts(latest);
  const end = countsKey(beforeLast ?? latest.total);
  const start = countsKey(first.total);
  if (!beforeLast) {
    // A cumulative end does not identify a final model call. Use the
    // repeated calls reachable from the first report inside the saved span.
    const pending = new Set([start]);
    for (const point of pending) {
      for (const [next, sample] of repeated.get(point) ?? []) {
        if (countsRegressed(latest.total, sample.total)) continue;
        rememberIncrement(calls, sample);
        pending.add(next);
      }
    }
    return calls;
  }

  // Every direct call increases the counter vector, so the endpoint order
  // lets us compare complete bridges while keeping each reported step.
  const edges = [...history].flatMap(([from, targets]) =>
    [...targets].map(([to, sample]) => ({ from, to, sample })),
  );
  edges.sort(
    (a, b) => compareCounts(a.sample.total, b.sample.total) || a.from.localeCompare(b.from),
  );
  const paths = new Map([[start, { reported: 0, inferred: 0 }]]);
  const predecessors = new Map<string, { from: string; sample: UsageSnapshot }>();
  for (const { from, to, sample } of edges) {
    if (countsRegressed(beforeLast, sample.total)) continue;
    const prefix = paths.get(from);
    if (!prefix) continue;
    const confirmed = repeated.get(from)?.has(to);
    const reported = prefix.reported + Number(!!confirmed);
    const inferred = prefix.inferred + Number(!confirmed);
    const known = paths.get(to);
    if (
      known &&
      (known.reported > reported || (known.reported === reported && known.inferred <= inferred))
    )
      continue;
    paths.set(to, { reported, inferred });
    predecessors.set(to, { from, sample });
  }
  for (let point = end; point !== start;) {
    const edge = predecessors.get(point);
    if (!edge) break;
    rememberIncrement(calls, edge.sample);
    point = edge.from;
  }
  return calls;
}

function hasUnresolvedTerminal(
  increments: UsageIncrements,
  root: string,
  observed: Iterable<string>,
) {
  const reached = reachableUsage(increments, [root]);
  if (reached.size > 0 && !terminalUsage(increments, root, reached)) return true;
  const observedPoints = [...observed];
  const otherPoints = reachableUsage(increments, observedPoints);
  const allPoints = new Set([root, ...reached.keys(), ...observedPoints, ...otherPoints.keys()]);
  const incoming = new Map<string, number>();
  for (const point of allPoints) {
    for (const target of increments.get(point)?.keys() ?? [])
      incoming.set(target, (incoming.get(target) ?? 0) + 1);
  }
  for (const point of allPoints) {
    const outgoing = increments.get(point)?.size ?? 0;
    // Several calls ending here can share the endpoint. One later call
    // cannot establish that every path continued beyond it.
    if (outgoing > 0 && (incoming.get(point) ?? 0) > outgoing) return true;
    if (
      point !== root &&
      !reached.has(point) &&
      outgoing > 1 &&
      !terminalUsage(increments, point, reachableUsage(increments, [point]))
    )
      return true;
  }
  return false;
}

function containsSpan(outer: UsageInterval, inner: UsageInterval) {
  return !countsRegressed(inner.start, outer.start) && !countsRegressed(outer.end, inner.end);
}

// Subtracting exact calls can fragment an outer measurement. Drop contained
// spans before that subtraction so a derived prefix cannot be added twice.
function maximalSpans(spans: UsageInterval[]) {
  return spans.filter(
    (span, index) =>
      !spans.some(
        (other, i) =>
          i !== index && containsSpan(other, span) && (i < index || !containsSpan(span, other)),
      ),
  );
}

function joinSpans(previous: UsageInterval, next: UsageInterval) {
  if (containsSpan(previous, next)) return previous;
  if (containsSpan(next, previous)) return next;
  if (
    countsRegressed(next.start, previous.start) ||
    countsRegressed(previous.end, next.start) ||
    countsRegressed(next.end, previous.end)
  )
    return;
  return { start: previous.start, end: next.end };
}

function measuredGrowth(
  points: Map<string, Counts>,
  increments: UsageIncrements,
  forward: UsageInterval[],
  replayStarts?: ReadonlyMap<string, Counts>,
  allowSpanResiduals = true,
  zeroReports?: ReadonlySet<string>,
) {
  const intervals: UsageInterval[] = [];
  for (const [key, targets] of increments) {
    const start = points.get(key) ?? replayStarts?.get(key);
    if (!start) continue;
    for (const [endKey, sample] of targets) {
      if (points.has(endKey)) intervals.push({ start, end: sample.total, modelCall: true });
    }
  }
  // Keep the observed order: ranges from different series may overlap.
  // Fold contained pieces as we go so they cannot hide a larger predecessor
  // from the next part of the same cumulative measurement.
  const spans: UsageInterval[] = [];
  const joins: UsageInterval[] = [];
  for (const observed of forward) {
    let span = observed;
    for (let previous = spans.at(-1); previous; previous = spans.at(-1)) {
      const joined = joinSpans(previous, span);
      if (!joined) break;
      if (joined !== previous && joined !== span)
        joins.push({ start: joined.start, end: span.start });
      spans.pop();
      span = joined;
    }
    spans.push(span);
  }
  for (const span of maximalSpans(spans)) {
    if (
      !intervals.some(
        ({ start, end }) => sameCounts(start, span.start) && sameCounts(end, span.end),
      )
    )
      intervals.push({ ...span });
  }
  // Paths sharing observed call boundaries can describe competing
  // continuations of the same series. Keep their common coverage once.
  const parents = new Map<string, string>();
  const root = (key: string) => {
    let parent = parents.get(key);
    while (parent && parent !== key) {
      key = parent;
      parent = parents.get(key);
    }
    return key;
  };
  for (const interval of intervals) {
    if (interval.modelCall)
      parents.set(root(countsKey(interval.end)), root(countsKey(interval.start)));
  }
  for (const interval of intervals) {
    if (interval.modelCall) interval.component = root(countsKey(interval.start));
  }
  intervals.sort((a, b) => compareCounts(a.start, b.start));
  const union = (ranges: UsageInterval[]) => {
    const disjoint: UsageInterval[] = [];
    for (const interval of ranges) {
      const uncovered = disjoint.reduce(
        (remaining, known) => remaining.flatMap((part) => subtractInterval(part, known)),
        [interval],
      );
      disjoint.push(...uncovered);
    }
    return disjoint;
  };
  // Compare evidence only where its ranges overlap. Independent
  // cumulative measurements contribute even when another range is
  // better supported by individual calls.
  const ranges: UsageInterval[][] = [];
  let rangeEnd = -1;
  for (const interval of intervals) {
    const start = interval.start.totalTokens;
    const previous = ranges.at(-1);
    if (
      !previous ||
      start > rangeEnd ||
      (start === rangeEnd && previous.every((known) => endsBefore(known, interval)))
    ) {
      ranges.push([]);
      rangeEnd = interval.end.totalTokens;
    }
    ranges[ranges.length - 1].push(interval);
    rangeEnd = Math.max(rangeEnd, interval.end.totalTokens);
  }
  const disjoint: UsageInterval[] = [];
  const alternatives = ranges.map((range) => {
    const exact = range.filter((interval) => interval.modelCall);
    const spans = range.filter((span) => !span.modelCall);
    // When a later call shares an independently reported cumulative
    // boundary, the span and the enclosing call can already cover it.
    const modelCalls = exact.filter(
      (call) =>
        !exact.some(
          (other) =>
            other !== call &&
            ((zeroReports?.has(countsKey(call.start)) && containsSpan(other, call)) ||
              (zeroReports?.has(countsKey(call.end)) &&
                !sameCounts(other.end, call.end) &&
                !endsBefore(call, other) &&
                !countsRegressed(call.end, other.start) &&
                !countsRegressed(other.end, call.end))) &&
            spans.some(
              (span) =>
                containsSpan(span, call) && !endsBefore(other, span) && !endsBefore(span, other),
            ),
        ),
    );
    const compatibleSpans: UsageInterval[] = [];
    const coveringSpans: { span: UsageInterval; covered: Set<UsageInterval> }[] = [];
    if (allowSpanResiduals) {
      // Recover a measured subrange that crossed into an exact call before
      // coalescing. A call start alone does not establish a separate
      // cumulative measurement: require an independent point inside it.
      const callBoundaries = new Set(
        modelCalls.flatMap(({ start, end }) => [countsKey(start), countsKey(end)]),
      );
      const measuredPoints = [...points].filter(([key]) => !callBoundaries.has(key));
      for (const span of [...spans]) {
        for (const call of modelCalls) {
          const end = call.start;
          if (countsRegressed(end, span.start) || sameCounts(end, span.start)) continue;
          if (
            measuredPoints.some(
              ([, point]) =>
                !countsRegressed(point, end) &&
                !countsRegressed(call.end, point) &&
                !countsRegressed(span.end, point),
            )
          )
            spans.push({ start: span.start, end });

          // Keep the endpoints within a coalesced measurement available for
          // alternative coverage. A zero-last report remains cumulative
          // evidence when a later last-call report uses the same boundary.
          for (const junction of joins) {
            if (!sameCounts(junction.start, span.start) || countsRegressed(end, junction.end))
              continue;
            for (const [key, point] of points) {
              if (
                !zeroReports?.has(key) ||
                countsRegressed(point, junction.end) ||
                countsRegressed(span.end, point)
              )
                continue;
              if (countsRegressed(point, end) && countsRegressed(end, point)) continue;
              const prefixEnd = countsRegressed(point, end) ? point : end;
              if (
                !countsRegressed(prefixEnd, junction.end) &&
                !countsRegressed(call.end, point) &&
                !sameCounts(prefixEnd, span.start)
              )
                spans.push({ start: span.start, end: prefixEnd });
            }
          }
        }
      }
    }
    for (const span of spans) {
      const overlapping = modelCalls.filter(
        (call) => !endsBefore(span, call) && !endsBefore(call, span),
      );
      const compatible = overlapping.every((call, index) =>
        overlapping
          .slice(index + 1)
          .every(
            (other) =>
              call.component === other.component ||
              endsBefore(call, other) ||
              endsBefore(other, call),
          ),
      );
      if (!overlapping.length || (allowSpanResiduals && compatible)) {
        compatibleSpans.push(span);
      } else if (allowSpanResiduals) {
        const covered = overlapping.filter((call) => containsSpan(span, call));
        // The span can replace the calls it contains. Union keeps the other
        // calls and clips the span at their comparable boundaries.
        if (covered.length) coveringSpans.push({ span, covered: new Set(covered) });
      }
    }
    const largest = maximalSpans(compatibleSpans);
    const mixed = union(range.filter((span) => !span.modelCall || modelCalls.includes(span)));
    const calls = union([...modelCalls, ...largest]);
    const options = [
      mixed,
      calls,
      ...coveringSpans.map(({ span, covered }) =>
        union([...modelCalls.filter((call) => !covered.has(call)), span, ...largest]),
      ),
    ];
    let best = mixed;
    let bestTotal = sumIntervals(best).totalTokens;
    for (const option of options.slice(1)) {
      const total = sumIntervals(option).totalTokens;
      if (option.length && total >= bestTotal) {
        best = option;
        bestTotal = total;
      }
    }
    disjoint.push(...best);
    return options;
  });
  const counts = uncoveredGrowth(alternatives, []);
  if (!disjoint.length) return;
  const end = disjoint.reduce(
    (latest, interval) => (compareCounts(interval.end, latest) > 0 ? interval.end : latest),
    disjoint[0].end,
  );
  return { counts, end, intervals: disjoint, alternatives };
}

function subtractInterval(interval: UsageInterval, known: UsageInterval): UsageInterval[] {
  const incomparable = (left: Counts, right: Counts) =>
    countsRegressed(left, right) && countsRegressed(right, left);
  const inside = (point: Counts, { start, end }: UsageInterval) =>
    !sameCounts(point, start) &&
    !sameCounts(point, end) &&
    !countsRegressed(point, start) &&
    !countsRegressed(end, point);
  if (
    (known.modelCall &&
      interval.modelCall &&
      known.component !== interval.component &&
      (inside(interval.start, known) ||
        inside(interval.end, known) ||
        inside(known.start, interval) ||
        inside(known.end, interval))) ||
    endsBefore(known, interval) ||
    endsBefore(interval, known) ||
    incomparable(known.start, interval.start) ||
    incomparable(known.start, interval.end) ||
    incomparable(known.end, interval.start) ||
    incomparable(known.end, interval.end)
  )
    return [interval];

  const remainder: UsageInterval[] = [];
  if (
    !sameCounts(interval.start, known.start) &&
    !countsRegressed(known.start, interval.start) &&
    !countsRegressed(interval.end, known.start)
  )
    remainder.push({ start: interval.start, end: known.start });
  if (
    !sameCounts(known.end, interval.end) &&
    !countsRegressed(known.end, interval.start) &&
    !countsRegressed(interval.end, known.end)
  )
    remainder.push({ start: known.end, end: interval.end });
  return remainder;
}

function uncoveredGrowth(ranges: UsageInterval[][][], accounted: UsageInterval[]): Counts {
  const uncovered = (intervals: UsageInterval[]) =>
    sumIntervals(
      accounted.reduce(
        (remaining, known) => remaining.flatMap((interval) => subtractInterval(interval, known)),
        intervals,
      ),
    );
  return ranges.reduce(
    (counts, options) =>
      addCounts(
        counts,
        options.reduce((best, option) => strongestCounts(best, uncovered(option)), zero),
      ),
    zero,
  );
}

function strongestCounts(left: Counts, right: Counts): Counts {
  return {
    inputTokens: Math.max(left.inputTokens, right.inputTokens),
    cachedInputTokens: Math.max(left.cachedInputTokens, right.cachedInputTokens),
    outputTokens: Math.max(left.outputTokens, right.outputTokens),
    totalTokens: Math.max(left.totalTokens, right.totalTokens),
  };
}

function addCounts(left: Counts, right: Counts): Counts {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };
}

function sumIntervals(intervals: UsageInterval[]): Counts {
  const result = { ...zero };
  for (const { start, end } of intervals) {
    result.inputTokens += end.inputTokens - start.inputTokens;
    result.cachedInputTokens += end.cachedInputTokens - start.cachedInputTokens;
    result.outputTokens += end.outputTokens - start.outputTokens;
    result.totalTokens += end.totalTokens - start.totalTokens;
  }
  return result;
}

export function selectUsageBoundary(
  baseline: UsageBaseline,
  confirmed: UsageBoundary | undefined,
  candidates: UsageSnapshot[],
  limit?: Counts,
) {
  const marker = baseline.reset;
  if (!marker) return { baseline, uncertain: false, before: undefined };
  const root = countsKey(marker);
  const after = reachableUsage(baseline.increments, [root]);
  const savedSeries = confirmed?.reset && sameCounts(marker, confirmed.reset);
  const anchoredStart =
    savedSeries && (confirmed.seriesStart ?? (confirmed.first && previousCounts(confirmed.first)));
  const observed = boundaryObservations(confirmed, candidates);
  const before = pointsBeforeReset(marker, new Map(), baseline.increments, observed, after);
  const savedEvidence = savedSeries && confirmed.turnEvidence;
  const history = savedSeries ? restoreUsageBoundary(confirmed) : undefined;
  const refinements = savedSeries
    ? candidates.filter((sample) => {
        if (sample.contextFull || before.has(countsKey(sample.total))) return false;
        const previous = previousCounts(sample);
        return previous
          ? !history?.increments.get(countsKey(previous))?.has(countsKey(sample.total))
          : !history?.pointReports.has(pointReportKey(sample));
      })
    : [...observed.values()];
  let terminalIncrements = baseline.increments;
  if (savedSeries && history) {
    // Older checkpoints mix evidence from several turns. Their saved end
    // supports incoming paths, but unrelated historical exits are not live
    // evidence from the predecessor.
    terminalIncrements = savedEvidence
      ? new Map()
      : legacyTurnCalls(history.increments, confirmed.first, confirmed.latest, candidates);
    if (savedEvidence)
      for (const sample of savedEvidence.calls) rememberIncrement(terminalIncrements, sample);
    for (const sample of refinements) rememberIncrement(terminalIncrements, sample);
  }
  let terminalRoot = anchoredStart ? countsKey(anchoredStart) : root;
  let reachable = reachableUsage(terminalIncrements, [terminalRoot]);
  const ambiguousPrefix =
    savedSeries &&
    hasUnresolvedTerminal(terminalIncrements, terminalRoot, [
      countsKey(confirmed.latest.total),
      ...(savedEvidence ? savedEvidence.points : []),
      ...candidates
        .filter((sample) => !sample.contextFull && !before.has(countsKey(sample.total)))
        .map((sample) => countsKey(sample.total)),
    ]);
  if (savedSeries) {
    const savedEnd = countsKey(confirmed.latest.total);
    // A completed checkpoint can prove its end even if individual calls
    // between its start and end were never reported.
    if (terminalRoot !== savedEnd && !reachable.has(savedEnd)) {
      terminalRoot = savedEnd;
      reachable = reachableUsage(terminalIncrements, [terminalRoot]);
    }
  }
  const terminal = terminalUsage(terminalIncrements, terminalRoot, reachable);
  // A point in the previous series cannot replace the reset or the last
  // confirmed total reached from it, even when it arrives later.
  const liveIncrements: UsageIncrements = new Map();
  if (savedSeries && !savedEvidence) {
    for (const sample of refinements) rememberIncrement(liveIncrements, sample);
  }
  const selected = savedSeries
    ? {
        ...baseline,
        latest:
          (savedEvidence ? terminal : linkedUsage(liveIncrements, confirmed.latest.total)) ??
          confirmed.latest,
      }
    : before.has(countsKey(baseline.latest.total))
      ? {
          ...baseline,
          latest: terminal ?? {
            contextFull: true,
            total: marker,
            last: undefined,
            lastIsZero: undefined,
          },
        }
      : baseline;
  const confirmedEnd = savedSeries ? selected.latest.total : terminal?.total;
  const uncertain =
    ambiguousPrefix ||
    (reachable.size > 0 && !terminal) ||
    refinements.some(
      (sample) =>
        !sample.contextFull &&
        !before.has(countsKey(sample.total)) &&
        sample.total.totalTokens > marker.totalTokens &&
        (!limit || !countsRegressed(limit, sample.total)) &&
        (!confirmedEnd || countsRegressed(confirmedEnd, sample.total)),
    );
  return { baseline: selected, uncertain, before };
}

function boundaryObservations(
  boundary: UsageBoundary | undefined,
  candidates: UsageSnapshot[] = [],
) {
  const samples = boundary
    ? [
        boundary.first,
        boundary.latest,
        ...(boundary.increments ?? []),
        ...(boundary.pointReports ?? []),
        ...candidates,
      ]
    : candidates;
  const observed = new Map<string, UsageSnapshot>();
  for (const sample of samples) {
    if (sample && !sample.contextFull) observed.set(countsKey(sample.total), sample);
  }
  return observed;
}

export function boundarySaw(boundary: UsageBoundary | undefined, counts: Counts) {
  if (!boundary) return false;
  return (
    boundary.seen?.includes(countsKey(counts)) ||
    sameCounts(boundary.latest.total, counts) ||
    (boundary.first && sameCounts(boundary.first.total, counts)) ||
    [boundary.latest, boundary.first, ...(boundary.increments ?? [])].some((sample) => {
      if (!sample) return false;
      const previous = previousCounts(sample);
      return sameCounts(sample.total, counts) || (previous && sameCounts(previous, counts));
    }) ||
    false
  );
}

export function advanceUsageBaseline(
  previous: UsageBaseline | undefined,
  received: UsageSnapshot,
): UsageBaseline {
  const seen = previous?.seen ?? new Set<string>();
  const increments = previous?.increments ?? new Map();
  const pointReports = previous?.pointReports ?? new Map<string, UsageSnapshot>();
  if (received.contextFull) {
    // Codex assigns the window size on overflow, even if the old total was higher.
    // Replaying the same reset must not discard growth since it was observed.
    if (previous?.reset && sameCounts(received.total, previous.reset)) return previous;
    const latest = linkedUsage(increments, received.total) ?? received;
    return { latest, reset: received.total, seen, increments, pointReports };
  }
  rememberIncrement(increments, received);
  rememberPointReport(pointReports, received);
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
  return {
    ...previous,
    latest,
    first: previous?.first ?? received,
    seen,
    increments,
    pointReports,
  };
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
  const measured = new Set<string>();
  const coveredPoints = new Map<string, Counts>();
  const workPoints = new Map<string, Counts>();
  const workSamples = new Map<string, UsageSnapshot>();
  const replayStarts = new Map<string, Counts>();
  let hasDetachedGrowth = false;
  const nonzeroWorkPoints = new Set<string>();
  const zeroWorkPoints = new Map<string, UsageSnapshot>();
  const workIncrements: UsageIncrements = new Map();
  const forward: UsageInterval[] = [];
  let forwardPoint: Counts | undefined;
  let previousZeroReport: Counts | undefined;
  let provedEnd: UsageSnapshot | undefined;
  let beforeReset: ResetEvidence | undefined;
  const historicalIncrements = startingUsage?.increments ?? new Map();
  const pointReports = new Map(startingUsage?.pointReports);
  const novelVariants = new Set<string>();
  const increments: UsageIncrements = new Map(
    [...historicalIncrements].map(([key, targets]) => [key, new Map(targets)]),
  );
  const priorMarker = startingUsage?.reset;
  const priorOld = priorMarker
    ? pointsBeforeReset(
        priorMarker,
        new Map(),
        historicalIncrements,
        boundaryObservations(boundary),
        reachableUsage(historicalIncrements, [countsKey(priorMarker)]),
      )
    : new Set<string>();
  const historicalCall = (sample: UsageSnapshot, previous: Counts) =>
    historicalIncrements.get(countsKey(previous))?.has(countsKey(sample.total));

  const historicalReport = (sample: UsageSnapshot) => {
    const previous = previousCounts(sample);
    return previous
      ? historicalCall(sample, previous)
      : startingUsage?.pointReports.has(pointReportKey(sample));
  };
  const record = (counts: Counts): TurnUsage | undefined => {
    if (snapshot && sameCounts(counts, snapshot)) return;
    snapshot = { threadId, turnId, ...counts, coverage: 'partial' };
    return snapshot;
  };
  const retain = (counts: Counts) =>
    !snapshot || counts.totalTokens >= snapshot.totalTokens ? record(counts) : undefined;
  const observeLast = (key: string, received: UsageSnapshot) => {
    if (received.lastIsZero === false) nonzeroWorkPoints.add(key);
    if (received.lastIsZero === true) zeroWorkPoints.set(key, received);
    if (received.lastIsZero !== undefined && !historicalReport(received)) novelVariants.add(key);
    return nonzeroWorkPoints.has(key) && novelVariants.has(key)
      ? zeroWorkPoints.get(key)
      : undefined;
  };
  const rememberWorkPoint = (key: string, received: UsageSnapshot) => {
    if (!workSamples.has(key) || !historicalReport(received)) workSamples.set(key, received);
  };
  const observePoint = (received: UsageSnapshot): TurnUsage | undefined => {
    const { total, lastIsZero } = received;
    const key = countsKey(total);
    const replayedWorkPoint = inheritedReset && measured.has(key) && !workPoints.has(key);
    const previous = previousCounts(received);
    const newCall =
      previous &&
      (workSamples.has(countsKey(previous)) ||
        (startingTotal && sameCounts(previous, startingTotal.total))) &&
      !historicalCall(received, previous);
    const stale =
      inheritedReset &&
      ((measured.has(key) && (!latest || !sameCounts(total, latest.total))) ||
        (startingUsage?.seen.has(key) &&
          !sameCounts(total, startingUsage.latest.total) &&
          !newCall));
    if (!stale) measured.add(key);
    if (!coveredFromStart) {
      // A shared absolute total is still an observed endpoint of this turn.
      // A last-call edge requires both endpoints in this segment of the turn.
      if (replayedWorkPoint) return;
      const newPoint = !workPoints.has(key);
      workPoints.set(key, total);
      rememberWorkPoint(key, received);
      rememberIncrement(workIncrements, received);
      // A repeated total can finish a newly observed cumulative interval.
      // Keep that observation separate from deduplication of point totals.
      const predecessor = lastIsZero ? previousZeroReport : undefined;
      // Preserve the interval between consecutive distinct first observations as
      // well as the one made by a replayed cumulative endpoint.
      const observeSpan = (start?: Counts) => {
        if (!stale && start && !sameCounts(total, start) && !countsRegressed(total, start))
          forward.push({ start, end: total });
      };
      if (newPoint) observeSpan(forwardPoint);
      if (!newPoint || predecessor !== forwardPoint) observeSpan(predecessor);
      if (newPoint) forwardPoint = total;
      previousZeroReport = !stale && lastIsZero ? total : undefined;
      if (!stale && (!latest || !countsRegressed(total, latest.total))) {
        baseline ??= total;
        firstMeasured ??= received;
        latest = received;
      }
      const zeroPoint = observeLast(key, received);
      const growth = measuredGrowth(
        workPoints,
        workIncrements,
        forward,
        replayStarts,
        true,
        new Set(zeroWorkPoints.keys()),
      );
      const growthEnd = growth && workSamples.get(countsKey(growth.end));
      for (const point of [growthEnd, zeroPoint]) {
        if (point && (!provedEnd || !countsRegressed(point.total, provedEnd.total)))
          provedEnd = point;
      }
      if (growth) return retain(growth.counts);
      if (zeroPoint) return retain(zero);
      return;
    }
    if (!baseline || countsRegressed(total, baseline)) return;
    rememberWorkPoint(key, received);
    const isHistoricalPoint =
      inheritedReset &&
      startingUsage?.seen.has(key) &&
      !sameCounts(total, startingUsage.latest.total);
    if (!historicalReport(received) || !isHistoricalPoint)
      rememberIncrement(workIncrements, received);

    // Independent work calls can be proved by both observed endpoints even
    // when their connection to the confirmed turn start is still missing.
    // Revisit those endpoints on every observation, including a late last
    // at a total that has already been measured.
    const connected = inheritedReset
      ? reachableUsage(workIncrements, [countsKey(baseline)])
      : undefined;
    const zeroPoint = observeLast(key, received);
    if (!stale || connected?.has(key)) coveredPoints.set(key, total);
    let next = !isHistoricalPoint || connected?.has(key) ? (zeroPoint ?? received) : undefined;
    for (const [endKey, sample] of connected ?? []) {
      coveredPoints.set(endKey, sample.total);
      if (!next || !countsRegressed(sample.total, next.total)) next = sample;
    }
    const previousTotal = latest?.total ?? baseline;
    if (next && !countsRegressed(next.total, previousTotal)) {
      const measuredZero =
        zeroPoint ||
        (lastIsZero === true &&
          !historicalReport(received) &&
          latest?.lastIsZero === false &&
          sameCounts(total, latest.total));
      latest = next;
      if (!sameCounts(next.total, previousTotal) || fresh || measuredZero) firstMeasured ??= next;
    }
    const anchored = firstMeasured &&
      latest && {
        start: baseline,
        end: latest.total,
        modelCall: workIncrements.get(countsKey(baseline))?.has(countsKey(latest.total))
          ? (true as const)
          : undefined,
      };
    if (connected) {
      const detached: UsageIncrements = new Map();
      for (const targets of workIncrements.values()) {
        for (const [end, sample] of targets) {
          if (!connected.has(end) && startingUsage?.seen.has(end))
            rememberIncrement(detached, sample);
        }
      }
      const points = new Map([...workSamples].map(([key, sample]) => [key, sample.total]));
      points.set(countsKey(baseline), baseline);
      if (anchored) {
        for (const [source, targets] of workIncrements) {
          if (source !== countsKey(baseline) && !connected.has(source)) continue;
          for (const sample of targets.values()) rememberIncrement(detached, sample);
        }
      }
      const growth = measuredGrowth(points, detached, anchored ? [anchored] : [], replayStarts);
      hasDetachedGrowth =
        !!growth &&
        (!anchored || !sameCounts(growth.counts, subtractCounts(anchored.end, anchored.start)));
      if (growth) return retain(growth.counts);
    }
    if (anchored) return retain(subtractCounts(anchored.end, anchored.start));
  };
  const recomputeAroundReset = (evidence: ResetEvidence): RunTurnUsage | undefined => {
    const root = countsKey(evidence.marker);
    const later = reachableUsage(evidence.increments, [root]);
    const before = pointsBeforeReset(
      evidence.marker,
      evidence.points,
      evidence.increments,
      workSamples,
      later,
    );
    evidence.before = before;
    const earlierPoints = new Map<string, Counts>();
    const laterPoints = new Map<string, Counts>();
    let end: UsageSnapshot | undefined;
    let unresolved = false;
    const start = evidence.start;
    const atOrAfterStart = (point: Counts) =>
      start
        ? !countsRegressed(point, start)
        : !startingUsage?.seen.has(countsKey(point)) ||
          sameCounts(point, startingUsage.latest.total) ||
          countsRegressed(startingUsage.latest.total, point);
    const replayPoints = new Set(replayStarts.keys());
    const fromStart = start && reachableUsage(evidence.increments, [countsKey(start)]);
    const origins = new Map<string, Set<string>>();
    const measuredFromReplay = new Set<string>();
    const rememberOrigin = (source: string, from: string) => {
      const path = new Set([from]);
      for (const key of path) {
        const atPoint = origins.get(key) ?? new Set<string>();
        atPoint.add(source);
        origins.set(key, atPoint);
        for (const end of evidence.increments.get(key)?.keys() ?? []) {
          if (workSamples.has(end)) {
            path.add(end);
            replayPoints.add(end);
            measuredFromReplay.add(end);
          }
        }
      }
    };
    for (const [source, point] of replayStarts) {
      if ((start && sameCounts(point, start)) || fromStart?.has(source)) continue;
      rememberOrigin(source, source);
    }
    const replayOnly = (key: string) => origins.has(key) && !fromStart?.has(key);
    const sharesOrigin = (from: string, to: string) => {
      const sources = origins.get(from);
      return sources && [...(origins.get(to) ?? [])].some((source) => sources.has(source));
    };
    const continuations: UsageInterval[] = [];
    const continuationOrigins = new Map<UsageInterval, Set<string>>();
    const continuationCovered = new Set<string>();
    const tips = new Map<string, Counts[]>();
    // Resolve continuations from the complete set of observations. A
    // delayed lower endpoint can be evidence for an earlier continuation.
    const samples = [...workSamples].sort(([, a], [, b]) => compareCounts(a.total, b.total));
    for (const [key, sample] of samples) {
      if (later.has(key) || !before.has(key) || historicalReport(sample)) continue;
      if (!replayOnly(key) && !fromStart?.has(key)) {
        const previous = previousCounts(sample);
        const limit = previous ?? sample.total;
        if (!previous || !workSamples.has(countsKey(previous))) {
          let originSet = new Set<string>();
          const enclosing = continuations.filter(
            ({ start, end }) =>
              !countsRegressed(sample.total, start) && !countsRegressed(end, sample.total),
          );
          for (const interval of enclosing) {
            for (const source of continuationOrigins.get(interval) ?? []) originSet.add(source);
          }
          if (!originSet.size) {
            let lowerBound: Counts | undefined;
            for (const [source, endpoints] of tips) {
              for (const tip of endpoints) {
                if (sameCounts(tip, sample.total) || countsRegressed(limit, tip)) continue;
                originSet.add(source);
                lowerBound = lowerBound ? strongestCounts(lowerBound, tip) : tip;
              }
            }
            if (lowerBound) {
              // Subtract the largest possible starting value of each
              // counter. The result is supported by every compatible tip.
              const interval = { start: lowerBound, end: sample.total };
              continuations.push(interval);
              continuationOrigins.set(interval, originSet);
            }
          }
          if (originSet.size) {
            continuationCovered.add(key);
            replayPoints.add(key);
            measuredFromReplay.add(key);
            for (const source of originSet) rememberOrigin(source, key);
          }
        }
      }
      if (!replayOnly(key) || !measuredFromReplay.has(key)) continue;
      for (const source of origins.get(key) ?? []) {
        const endpoints = tips.get(source) ?? [];
        endpoints.push(sample.total);
        tips.set(source, endpoints);
      }
    }
    const beforeWindow = evidence.forward.filter(
      ({ start, end }) =>
        !later.has(countsKey(start)) &&
        !later.has(countsKey(end)) &&
        !continuationCovered.has(countsKey(end)) &&
        (!replayOnly(countsKey(end)) || sharesOrigin(countsKey(start), countsKey(end))),
    );
    beforeWindow.push(...continuations);
    let previous: Counts | undefined;
    for (const [key, point] of evidence.points) {
      if (workSamples.has(key) && before.has(key) && atOrAfterStart(point)) previous = point;
    }
    for (const [key, point] of evidence.afterMarker) {
      // Use arrival order within the proven old series, even above the marker.
      if (!before.has(key) || !atOrAfterStart(point)) continue;
      if (
        previous &&
        !sameCounts(point, previous) &&
        !countsRegressed(point, previous) &&
        !continuationCovered.has(key) &&
        (!replayOnly(key) || sharesOrigin(countsKey(previous), key))
      )
        beforeWindow.push({ start: previous, end: point });
      previous = point;
    }
    for (const [key, sample] of workSamples) {
      if (later.has(key)) {
        laterPoints.set(key, sample.total);
        if (!end || !countsRegressed(sample.total, end.total)) end = sample;
        continue;
      }
      unresolved ||= !before.has(key);
      if (!atOrAfterStart(sample.total) && !replayPoints.has(key)) continue;
      earlierPoints.set(key, sample.total);
      // A boundary reached by the predecessor alone says nothing about a
      // zero-token call. Only actual work evidence can report a zero.
      if (
        start &&
        before.has(key) &&
        !replayOnly(key) &&
        atOrAfterStart(sample.total) &&
        !sameCounts(sample.total, start)
      )
        beforeWindow.push({ start, end: sample.total });
    }
    const terminal = end;
    evidence.end =
      terminal &&
      !unresolved &&
      terminalUsage(evidence.increments, root, later) &&
      [...laterPoints.values()].every((point) => !countsRegressed(terminal.total, point))
        ? terminal
        : undefined;

    const earlierStarts = new Map([...replayStarts].filter(([key]) => !later.has(key)));
    const laterStarts = new Map([...replayStarts].filter(([key]) => later.has(key)));
    const earlierGrowth = measuredGrowth(
      earlierPoints,
      evidence.increments,
      beforeWindow,
      earlierStarts,
      true,
      evidence.zeroReports,
    );
    const laterGrowth = measuredGrowth(laterPoints, evidence.increments, [], laterStarts);
    if (laterGrowth) {
      // Charge each proven series and the uncovered part of any interval
      // whose series is still unknown.
      const provedEarlier = new Map([...earlierPoints].filter(([key]) => before.has(key)));
      const provedIntervals = beforeWindow.filter(
        ({ start, end }) => before.has(countsKey(start)) && before.has(countsKey(end)),
      );
      const provedGrowth = measuredGrowth(
        provedEarlier,
        evidence.increments,
        provedIntervals,
        earlierStarts,
        false,
      );
      const accounted = [...(provedGrowth?.intervals ?? []), ...laterGrowth.intervals];
      const alternatives = earlierGrowth?.alternatives ?? [];
      const combined = addCounts(sumIntervals(accounted), uncoveredGrowth(alternatives, accounted));
      const measured = addCounts(
        laterGrowth.counts,
        uncoveredGrowth(alternatives, laterGrowth.intervals),
      );
      return record(
        strongestCounts(combined, strongestCounts(earlierGrowth?.counts ?? zero, measured)),
      );
    }
    if (earlierGrowth) return record(earlierGrowth.counts);
    if (
      [...zeroWorkPoints.keys()].some(
        (key) =>
          novelVariants.has(key) &&
          nonzeroWorkPoints.has(key) &&
          (earlierPoints.has(key) || laterPoints.has(key) || replayStarts.has(key)),
      )
    )
      return record(zero);
    if (snapshot && !sameCounts(snapshot, zero)) {
      snapshot = undefined;
      return { threadId, turnId, coverage: 'unknown' };
    }
  };
  const hasUnresolvedWindowEnd = () => {
    if (!inheritedReset) return false;
    const root = countsKey(inheritedReset);
    const windowCalls = beforeReset?.increments ?? increments;
    const after = reachableUsage(windowCalls, [root]);
    // A confirmed start belongs to this turn. Branches in its predecessor
    // have already been resolved at the handoff.
    const start = coveredFromStart && startingTotal && countsKey(startingTotal.total);
    if (start) {
      return hasUnresolvedTerminal(workIncrements, start, workSamples.keys());
    }
    return after.size > 0 && !terminalUsage(windowCalls, root, after);
  };
  return {
    observe(received: UsageSnapshot): RunTurnUsage | undefined {
      if (closed) return;
      const { total, contextFull } = received;
      if (!contextFull) {
        const previous = previousCounts(received);
        const key = countsKey(total);
        const replay = historicalReport(received);
        if (replay) replayStarts.set(key, total);
        if (replay && (priorOld.has(key) || beforeReset)) {
          // A copied report can corroborate a newly observed zero.
          observeLast(key, received);
          return beforeReset && recomputeAroundReset(beforeReset);
        }
        if (
          beforeReset &&
          !previous &&
          startingUsage &&
          !sameCounts(total, startingUsage.latest.total) &&
          boundarySaw(boundary, total) &&
          (priorOld.has(key) || total.totalTokens < beforeReset.marker.totalTokens)
        ) {
          if (received.lastIsZero === true) {
            observeLast(key, received);
            return recomputeAroundReset(beforeReset);
          }
          return;
        }
        rememberIncrement(increments, received);
        rememberPointReport(pointReports, received);
        if (beforeReset) {
          const zeroPoint = observeLast(key, received);
          if (!workSamples.has(key)) beforeReset.afterMarker.set(key, total);
          workSamples.set(key, zeroPoint ?? received);
          rememberIncrement(beforeReset.increments, received);
          return recomputeAroundReset(beforeReset);
        }
        return observePoint(received);
      }
      if (inheritedReset && sameCounts(total, inheritedReset)) return;
      const linked = linkedUsage(increments, total);
      const after = reachableUsage(increments, [countsKey(total)]);
      const start = coveredFromStart ? baseline : undefined;
      // A late marker can confirm that the original starting total was in a
      // different series, even if every observed work point is already linked.
      if (
        (inheritedReset !== undefined && !beforeReset) ||
        (start && !sameCounts(start, total) && !after.has(countsKey(start))) ||
        !linked ||
        !latest ||
        !sameCounts(linked.total, latest.total) ||
        [...workSamples.keys()].some((key) => !after.has(key)) ||
        replayStarts.size > 0
      ) {
        const points = new Map(start ? coveredPoints : workPoints);
        const ownIncrements: UsageIncrements = new Map();
        const ownEnds = new Map<string, UsageSnapshot>();
        for (const targets of workIncrements.values()) {
          for (const [key, sample] of targets) {
            if (historicalReport(sample)) continue;
            rememberIncrement(ownIncrements, sample);
            ownEnds.set(key, sample);
          }
        }
        const copied = new Set<string>();
        for (const [key, sample] of workSamples) {
          const ownCall = ownEnds.get(key);
          if (ownCall) {
            workSamples.set(key, ownCall);
            continue;
          }
          const copiedPoint =
            replayStarts.has(key) && (zeroWorkPoints.has(key) || !novelVariants.has(key));
          if (!copiedPoint && (!historicalReport(sample) || novelVariants.has(key))) continue;
          copied.add(key);
          points.delete(key);
          workSamples.delete(key);
        }
        if (start) points.set(countsKey(start), start);
        beforeReset = {
          marker: total,
          start,
          points,
          zeroReports: new Set([...zeroWorkPoints.keys()].filter((key) => points.has(key))),
          increments: ownIncrements,
          forward: forward.filter(
            ({ start, end }) => !copied.has(countsKey(start)) && !copied.has(countsKey(end)),
          ),
          afterMarker: new Map(),
          before: new Set(),
        };
        coveredFromStart = false;
        hasDetachedGrowth = false;
        baseline = undefined;
        latest = undefined;
        firstMeasured = undefined;
        workPoints.clear();
        workIncrements.clear();
        forward.length = 0;
        forwardPoint = undefined;
        previousZeroReport = undefined;
        provedEnd = undefined;
        coveredPoints.clear();
      }
      inheritedReset = total;
      if (beforeReset) return recomputeAroundReset(beforeReset);
    },
    crossedReset: () => beforeReset !== undefined,
    isBeforeReset: (sample: UsageSnapshot) => beforeReset?.before.has(countsKey(sample.total)),
    boundary(): UsageBoundary | undefined {
      const measuredEnd =
        provedEnd && (!latest || !countsRegressed(provedEnd.total, latest.total))
          ? provedEnd
          : latest;
      const end = beforeReset ? beforeReset.end : measuredEnd;
      if (
        !end ||
        (!beforeReset && !firstMeasured && !provedEnd) ||
        hasDetachedGrowth ||
        hasUnresolvedWindowEnd()
      )
        return;
      // An interval can end below a plausible terminal sample. In that case the
      // successor must start with its own observed growth until it has a boundary.
      if (
        !beforeReset &&
        [...workSamples.values()].some(
          (sample) =>
            (!coveredFromStart || !historicalReport(sample)) &&
            countsRegressed(end.total, sample.total),
        )
      )
        return;
      const seriesStart =
        beforeReset?.marker ??
        (inheritedReset && coveredFromStart ? startingTotal?.total : undefined);
      const seriesCalls = beforeReset?.increments ?? workIncrements;
      const seriesPoints = beforeReset
        ? [...reachableUsage(seriesCalls, [countsKey(beforeReset.marker)]).keys()]
        : [...workSamples.keys()];
      const seriesPointSet =
        beforeReset && new Set([countsKey(beforeReset.marker), ...seriesPoints]);
      return serializeUsageBoundary({
        latest: end,
        first: firstMeasured,
        reset: inheritedReset,
        seriesStart,
        pointReports,
        turnEvidence: seriesStart
          ? {
              points: seriesPoints,
              calls: [...seriesCalls.entries()].flatMap(([key, targets]) =>
                !seriesPointSet || seriesPointSet.has(key) ? [...targets.values()] : [],
              ),
            }
          : undefined,
        seen: new Set([
          ...(startingUsage?.seen ?? []),
          ...measured,
          ...(beforeReset ? workSamples : workPoints).keys(),
        ]),
        increments,
      });
    },
    finish(completed: boolean): TurnUsage | undefined {
      const final =
        !closed &&
        completed &&
        coveredFromStart &&
        firstMeasured &&
        snapshot &&
        !hasDetachedGrowth &&
        !hasUnresolvedWindowEnd()
          ? { ...snapshot, coverage: 'complete' as const }
          : undefined;
      closed = true;
      return final;
    },
  };
}
