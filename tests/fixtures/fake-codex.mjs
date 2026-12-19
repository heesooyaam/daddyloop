import { createHash } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const mode = process.argv[2] ?? 'happy';
const sharedAbort = mode.startsWith('shared-usage-abort');
const firstUsage = mode.startsWith('first-review-usage:');
const firstUsageCase = mode.split(':')[1];
const firstUsageLater = mode.includes(':later');
const firstUsagePrior = firstUsage && firstUsageCase.startsWith('prior-');
const sharedOrder = mode.split(':')[1];
const resumedUsage = mode.startsWith('resumed-usage-');
const resumedWithoutBaseline = mode.startsWith('resumed-usage-no-baseline-');
const reviewCompaction = mode.startsWith('compact-usage-') || mode === 'compact-success';
const windowWithoutBaseline = mode.startsWith('compact-usage-window-no-baseline');
const resumedWindow = mode.startsWith('window-resume-');
const checkpointProducer = mode.startsWith('window-checkpoint-a');
const checkpointConsumer = mode.startsWith('window-checkpoint-b');
const knownZero = mode.includes(':known-zero:');
const refineReset = mode.includes(':refine-reset:');
const repeatRefinement = refineReset && mode.includes(':repeat:');
const refineWindow = (id) => {
  fullWindow(id);
  windowUsage(id, 1);
  windowUsage(id, 2);
};
const lateWindow = mode.includes(':boundary-reclassify:');
const oldWindowTail = mode.includes(':old-window-tail:');
const splitWindow = mode.includes(':split-window:');
const directAfterMarker = mode.includes(':direct-after-marker:');
const windowGap = mode.includes(':window-gap:');
const checkpointFourth = mode === 'window-checkpoint-d';
const checkpointSuccessor = mode.startsWith('window-checkpoint-c');
const compactHandoff = mode.startsWith('compact-usage-window-handoff:');
const sharedZero = mode.includes(':zero-proof:');
const zeroPair = mode.endsWith('transition');
const zeroMarkerFirst =
  sharedZero && ((!zeroPair && !mode.endsWith(':echo')) || mode.includes(':marker-first:'));
const priorNonzero = mode.includes('ordered-transition') || mode.includes('reverse-transition');
const forwardsBoundary = mode.includes(':forward-boundary:');
const highBoundary = forwardsBoundary && mode.includes(':high-');
const overflowOrder = mode.startsWith('compact-usage-overflow:') ? mode.split(':')[1] : '';
const sharedWindowPoint = mode.includes('shared-window-point') || mode.includes(':direct-shared:');
const equalWindowTotals = mode.includes(':equal-total:');
const reversedWindow = mode.includes('reversed-window');
const windowOrder = mode.split(':')[1];
const interveningTurn = sharedOrder === 'intervening';
const replayAfterWindowGrowth = mode === 'compact-usage-window-reset-repeat';
const threadId = 'thread-fixture',
  turnId =
    firstUsagePrior && firstUsageLater
      ? 'turn-prior-second'
      : mode === 'shared-usage-intervening'
        ? 'turn-intervening'
        : checkpointFourth
          ? 'turn-fourth'
          : checkpointSuccessor
            ? 'turn-third'
            : sharedAbort ||
                resumedUsage ||
                resumedWindow ||
                checkpointConsumer ||
                (firstUsage && !firstUsageCase.startsWith('prior'))
              ? 'turn-second'
              : 'turn-fixture';
const counts = (n, totalTokens = 131 * n) => ({
  inputTokens: 100 * n,
  cachedInputTokens: 25 * n,
  outputTokens: 30 * n,
  reasoningOutputTokens: 5 * n,
  totalTokens,
});
const sendUsage = (id, tokenUsage, thread = threadId) => {
  send({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId: thread,
      turnId: id,
      tokenUsage,
    },
  });
};
const usage = (id, count, last = 1, thread = threadId) =>
  sendUsage(id, { total: counts(count), last: counts(last) }, thread);
const fullWindow = (id) =>
  sendUsage(id, { modelContextWindow: 8192, total: counts(0, 8192), last: counts(0, 8192) });
const windowUsage = (id, count, last = 1) =>
  sendUsage(id, {
    modelContextWindow: 8192,
    total: counts(count, 8192 + 131 * count),
    last: counts(last),
  });
const insidePair = (id, sharedTotals = false, last = 1) => {
  sendUsage(id, {
    total: {
      ...counts(0, sharedTotals ? 8585 : 8601),
      inputTokens: 310,
      cachedInputTokens: 77,
      outputTokens: 92,
    },
    last: last === null ? undefined : counts(last),
  });
  sendUsage(id, {
    total: {
      ...counts(0, sharedTotals ? 8454 : 8470),
      inputTokens: 210,
      cachedInputTokens: 52,
      outputTokens: 62,
    },
    last: last === null ? undefined : counts(last),
  });
};
const rejoinCalls = (id) => {
  refineWindow(id);
  windowUsage(id, 3);
  windowUsage(id, 4, 3);
  windowUsage(id, 5, 2);
  windowUsage(id, 5);
  if (mode.endsWith(':extend')) windowUsage(id, 6);
};
const interleavedUsage = (id) => {
  windowUsage(id, 10);
  windowUsage(id, 12, 0);
  fullWindow(id);
  sendUsage(id, { total: counts(13, 9912), last: counts(2) });
  sendUsage(id, { total: counts(11, 9650), last: counts(0) });
  if (!mode.endsWith(':control')) {
    const unusual = mode.includes(':incompatible');
    const total = mode.endsWith(':shift') ? 9490 : unusual ? 9500 : 9504;
    sendUsage(id, {
      total: {
        inputTokens: unusual ? 1204 : 990,
        cachedInputTokens: unusual ? 300 : 246,
        outputTokens: unusual ? 361 : 297,
        totalTokens: total + 7,
      },
      last: { inputTokens: 5, cachedInputTokens: 1, outputTokens: 2, totalTokens: 7 },
    });
    sendUsage(id, {
      total: {
        inputTokens: unusual ? 1199 : 985,
        cachedInputTokens: unusual ? 299 : 245,
        outputTokens: unusual ? 359 : 295,
        totalTokens: total,
      },
      last: counts(0),
    });
  }
  windowUsage(id, 1);
  windowUsage(id, 2);
};
const paddingOrigin = {
  inputTokens: 990,
  cachedInputTokens: 248,
  outputTokens: 298,
  totalTokens: 9490,
};
const paddingEnd = {
  inputTokens: 1210,
  cachedInputTokens: 303,
  outputTokens: 363,
  totalTokens: 9775,
};
const cumulativePadding = (id) => {
  sendUsage(id, { total: paddingOrigin, last: counts(0) });
  sendUsage(id, {
    total: {
      inputTokens: 1210,
      cachedInputTokens: 303,
      outputTokens: 363,
      totalTokens: mode.endsWith(':tie-raised') ? 9884 : mode.endsWith(':tie') ? 9883 : 9775,
    },
    last: counts(0),
  });
};
const returnBranch = (id) =>
  sendUsage(id, {
    total: counts(4, 8716),
    last: { inputTokens: 50, cachedInputTokens: 12, outputTokens: 15, totalTokens: 56 },
  });
const paddingCall = (id, second = false) => {
  const outside = mode.includes(':five-outside') || (second && mode.includes(':five-two-outside'));
  let start;
  const touching = mode.match(/:five-exact-(touch|gap)/)?.[1];
  const boundary = mode.match(/:five-boundary-(end|start|control)/)?.[1];
  if (touching)
    start = {
      inputTokens: 996,
      cachedInputTokens: 249,
      outputTokens: 299,
      totalTokens: touching === 'touch' ? 9497 : 9496,
    };
  else if (boundary)
    start =
      boundary === 'start'
        ? { inputTokens: 1001, cachedInputTokens: 251, outputTokens: 301, totalTokens: 9503 }
        : boundary === 'end'
          ? { inputTokens: 997, cachedInputTokens: 250, outputTokens: 300, totalTokens: 9498 }
          : { inputTokens: 996, cachedInputTokens: 249, outputTokens: 299, totalTokens: 9496 };
  else if (outside)
    start = { inputTokens: 950, cachedInputTokens: 237, outputTokens: 400, totalTokens: 9440 };
  else if (!second)
    start = { inputTokens: 976, cachedInputTokens: 244, outputTokens: 292, totalTokens: 9470 };
  else if (mode.includes(':five-two-touch'))
    start = { inputTokens: 980, cachedInputTokens: 245, outputTokens: 293, totalTokens: 9475 };
  else if (mode.includes(':five-two-overlap'))
    start = { inputTokens: 978, cachedInputTokens: 244, outputTokens: 292, totalTokens: 9473 };
  else if (mode.includes(':five-two-straddle'))
    start = { inputTokens: 985, cachedInputTokens: 246, outputTokens: 294, totalTokens: 9487 };
  else start = { inputTokens: 986, cachedInputTokens: 246, outputTokens: 295, totalTokens: 9482 };
  sendUsage(id, { total: start, last: counts(0) });
  sendUsage(id, {
    total: {
      inputTokens: start.inputTokens + 4,
      cachedInputTokens: start.cachedInputTokens + 1,
      outputTokens: start.outputTokens + 1,
      totalTokens: start.totalTokens + 5,
    },
    last: { inputTokens: 4, cachedInputTokens: 1, outputTokens: 1, totalTokens: 5 },
  });
};
const paddingCalls = (id) => {
  if (mode.includes('-swapped')) paddingCall(id, true);
  paddingCall(id);
  if (mode.includes(':five-two-') && !mode.includes('-swapped')) paddingCall(id, true);
};
const secondReplayStart = (id) =>
  sendUsage(id, {
    total: { inputTokens: 360, cachedInputTokens: 65, outputTokens: 84, totalTokens: 8630 },
    last: { inputTokens: 50, cachedInputTokens: 10, outputTokens: 20, totalTokens: 71 },
  });
const replayPredecessor = (id) => {
  if (mode.includes(':legacy-shortcut-') || mode.includes(':legacy-zero-end-')) {
    if (mode.includes(':legacy-zero-end-')) windowUsage(id, 3);
    else windowUsage(id, 3, 0);
    if (!mode.includes('-partial-')) windowUsage(id, 4);
    if (mode.includes(':legacy-shortcut-')) windowUsage(id, 5);
    if (mode.includes('-fork-')) {
      if (mode.includes(':legacy-zero-end-')) oldBranch(id);
      else gapFork(id);
    }
  }
  if (mode.includes(':legacy-owner-a') && !mode.endsWith('-control')) windowUsage(id, 3, 0);
  if (mode.includes(':legacy-first-')) {
    windowUsage(id, 3);
    if (mode.includes(':legacy-first-fork-')) prefixCall(id);
  }
  if (mode.includes(':legacy-return-')) {
    windowUsage(id, 3, 0);
    if (mode.includes(':legacy-return-b-')) {
      oldBranch(id);
      returnBranch(id);
    }
  }
  if (mode.includes(':legacy-owner-b')) {
    windowUsage(id, 3, 0);
    oldBranch(id);
  }
  if (mode.includes(':replay-end') || mode.includes(':self-reset-end')) windowUsage(id, 5);
  if (
    mode.includes(':replay-old') ||
    mode.includes(':replay-new') ||
    mode.includes(':self-reset-new')
  )
    windowUsage(id, 6);
};
const secondJoin = (id) =>
  sendUsage(id, {
    total: counts(5, 8847),
    last: { inputTokens: 50, cachedInputTokens: 12, outputTokens: 15, totalTokens: 56 },
  });
const joinPoint = (id) =>
  sendUsage(id, {
    total: { inputTokens: 450, cachedInputTokens: 113, outputTokens: 135, totalTokens: 8791 },
    last: counts(0),
  });
const partialPaddingStart = {
  inputTokens: 961,
  cachedInputTokens: 241,
  outputTokens: 289,
  totalTokens: 9451,
};
const crossPaddingStart = {
  inputTokens: 960,
  cachedInputTokens: 240,
  outputTokens: 288,
  totalTokens: mode.includes(':pair-touch') ? 9450 : 9449,
};
const paddingStart = mode.includes(':partial-padding') ? partialPaddingStart : crossPaddingStart;
const extraEnd = {
  inputTokens: paddingStart.inputTokens + 40,
  cachedInputTokens: paddingStart.cachedInputTokens + 10,
  outputTokens: paddingStart.outputTokens + 12,
  totalTokens: paddingStart.totalTokens + 52,
};
const extraPadding = (id) => {
  const partial = mode.includes(':partial-padding');
  const crossPadding = mode.includes('-cross-padding');
  const start = partial
    ? partialPaddingStart.totalTokens
    : crossPadding
      ? crossPaddingStart.totalTokens
      : mode.endsWith('-overlap')
        ? 9439
        : mode.endsWith('-touch')
          ? 9438
          : mode.endsWith('-shift')
            ? 9437
            : 9200;
  const inputTokens = partial ? partialPaddingStart.inputTokens : crossPadding ? 960 : 700;
  const cachedInputTokens = partial
    ? partialPaddingStart.cachedInputTokens
    : crossPadding
      ? 240
      : 175;
  const outputTokens = partial ? partialPaddingStart.outputTokens : crossPadding ? 288 : 210;
  sendUsage(id, {
    total: { inputTokens, cachedInputTokens, outputTokens, totalTokens: start },
    last: counts(0),
  });
  const splitPoints = {
    interior: [[979, 244, 292, 9474]],
    'copy-start': [[978, 244, 292, 9473]],
    'copy-end': [
      [
        980,
        245,
        293,
        9475,
        { inputTokens: 4, cachedInputTokens: 1, outputTokens: 1, totalTokens: 5 },
      ],
    ],
    two: [
      [970, 243, 291, 9463],
      [979, 244, 292, 9474],
    ],
    'outside-overlap': [[988, 247, 297, 9485]],
    'copy-origin': [[990, 248, 298, 9490]],
  };
  const interior = (mode.match(/:split-([^:]+):/)?.[1] ?? '')
    .split('+')
    .flatMap((point) => splitPoints[point] ?? []);
  const emitInterior = () => {
    for (const [
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens,
      last = counts(0),
    ] of interior) {
      sendUsage(id, {
        total: { inputTokens, cachedInputTokens, outputTokens, totalTokens },
        last,
      });
    }
  };
  if (!mode.includes(':split-late')) emitInterior();
  const last = mode.includes(':extra-call')
    ? { inputTokens: 40, cachedInputTokens: 10, outputTokens: 12, totalTokens: 52 }
    : counts(0);
  sendUsage(id, {
    total: {
      inputTokens: inputTokens + 40,
      cachedInputTokens: cachedInputTokens + 10,
      outputTokens: outputTokens + 12,
      totalTokens: start + 52,
    },
    last,
  });
  if (mode.includes(':split-late')) emitInterior();
};
const nestedCalls = (id) => {
  const cross = mode.endsWith(':crossing');
  const start = cross ? 9700 : mode.endsWith(':separate') ? 9800 : 9570;
  if (mode.endsWith(':pad-first')) cumulativePadding(id);
  windowUsage(id, 10, mode.includes(':five-exact-') ? 0 : 1);
  windowUsage(id, 12, mode.endsWith(':span') ? 0 : 2);
  const extraFirst = mode.includes(':pair-extra-first');
  const otherPair = () => {
    if (!mode.includes(':pad-last') || mode.includes(':without-padding')) return;
    if (mode.includes(':repeat-pair-start-before'))
      sendUsage(id, { total: paddingStart, last: counts(0) });
    cumulativePadding(id);
    if (mode.includes(':repeat-pair-start-after'))
      sendUsage(id, { total: paddingStart, last: counts(0) });
  };
  const duplicate = (position) => {
    const report = mode.match(new RegExp(':duplicate-' + position + '-(extra|other|origin)'))?.[1];
    if (report) {
      const total = { extra: extraEnd, other: paddingEnd, origin: paddingOrigin }[report];
      sendUsage(id, { total, last: counts(0) });
    }
  };
  duplicate('before');
  if (extraFirst) extraPadding(id);
  else otherPair();
  duplicate('between');
  if (mode.includes(':boundary-between')) paddingCall(id);
  if (extraFirst) otherPair();
  if (mode.includes(':five-') && mode.endsWith('-reverse')) paddingCalls(id);
  if (!extraFirst && mode.includes(':extra-')) extraPadding(id);
  duplicate('after');
  fullWindow(id);
  sendUsage(id, {
    total: {
      ...counts(0, start + 131),
      inputTokens: cross ? 1250 : 1150,
      cachedInputTokens: cross ? 313 : 288,
      outputTokens: cross ? 375 : 345,
    },
    last: counts(1),
  });
  sendUsage(id, {
    total: {
      ...counts(0, start),
      inputTokens: cross ? 1150 : 1050,
      cachedInputTokens: cross ? 288 : 263,
      outputTokens: cross ? 345 : 315,
    },
    last: counts(0),
  });
  windowUsage(id, 1);
  windowUsage(id, 2);
  if (
    mode.includes(':five-') &&
    !mode.endsWith('-reverse') &&
    !process.argv[4] &&
    !mode.includes(':boundary-between')
  )
    paddingCalls(id);
};
const gapBranch = (id) =>
  sendUsage(id, {
    total: { ...counts(0, 8660), inputTokens: 350, cachedInputTokens: 88, outputTokens: 105 },
    last: mode.endsWith(':branch-chain')
      ? { ...counts(0, 75), inputTokens: 50, cachedInputTokens: 13, outputTokens: 15 }
      : { ...counts(0, 206), inputTokens: 150, cachedInputTokens: 38, outputTokens: 45 },
  });
const gapFork = (id) =>
  sendUsage(id, {
    total: { ...counts(0, 8791), inputTokens: 450, cachedInputTokens: 113, outputTokens: 135 },
    last: { ...counts(0, 75), inputTokens: 50, cachedInputTokens: 13, outputTokens: 15 },
  });
const secondResetExit = (id) =>
  sendUsage(id, {
    total: { ...counts(0, 8922), inputTokens: 550, cachedInputTokens: 138, outputTokens: 165 },
    last: { ...counts(0, 75), inputTokens: 50, cachedInputTokens: 13, outputTokens: 15 },
  });
const oldBranch = (id) =>
  sendUsage(id, {
    total: { ...counts(0, 8660), inputTokens: 350, cachedInputTokens: 88, outputTokens: 105 },
    last: { ...counts(0, 75), inputTokens: 50, cachedInputTokens: 13, outputTokens: 15 },
  });
const largeMarker = (id) =>
  sendUsage(id, { modelContextWindow: 16384, total: counts(0, 16384), last: counts(0, 16384) });
const bridgeStart = (id) =>
  sendUsage(id, {
    total: counts(1, 16515),
    last: mode.endsWith('new-edge')
      ? { ...counts(0, 71), inputTokens: 50, cachedInputTokens: 10, outputTokens: 20 }
      : counts(1),
  });
const bridgeHistory = (id) => {
  bridgeStart(id);
  sendUsage(id, { total: counts(6, 17000), last: counts(1) });
};
const prefixCall = (id) => {
  if (mode.includes(':prefix-zero')) windowUsage(id, 2, 0);
  else
    sendUsage(id, {
      total: { ...counts(0, 8506), inputTokens: 240, cachedInputTokens: 60, outputTokens: 72 },
      last: { ...counts(0, 52), inputTokens: 40, cachedInputTokens: 10, outputTokens: 12 },
    });
};
const disjointBreakdown = (id) => {
  if (mode.includes(':nested:')) return nestedCalls(id);
  const input = mode.endsWith(':high')
    ? 1400
    : mode.endsWith(':input-touch')
      ? 900
      : mode.endsWith(':input-gap')
        ? 899
        : mode.endsWith(':input-cross')
          ? 901
          : mode.endsWith(':input-end-control')
            ? 1201
            : mode.endsWith(':input-end-mismatch')
              ? 1050
              : 400;
  const upper = mode.includes(':input-') ? { cachedInputTokens: 275, outputTokens: 350 } : {};
  const lower = mode.includes(':input-') ? { cachedInputTokens: 250, outputTokens: 320 } : {};
  const start = mode.endsWith(':touch')
    ? 9764
    : mode.endsWith(':shift')
      ? 9765
      : mode.endsWith(':cross') || mode.includes(':input-')
        ? 9700
        : 10000;
  windowUsage(id, 10);
  windowUsage(id, 12, 2);
  fullWindow(id);
  sendUsage(id, {
    total: { ...counts(15, start + 131), ...upper, inputTokens: input + 100 },
    last: counts(1),
  });
  sendUsage(id, {
    total: { ...counts(14, start), ...lower, inputTokens: input },
    last: counts(1),
  });
  windowUsage(id, 1);
  windowUsage(id, 2);
};
const historicalCallPoint = (id, n) =>
  sendUsage(id, {
    total: counts(n, 8192 + 131 * n),
    last: { inputTokens: 50, cachedInputTokens: 10, outputTokens: 20, totalTokens: 71 },
  });
const boundaryZeroVariants = (id) => {
  usage(id, 1);
  usage(id, 2);
  if (!mode.endsWith(':own-zero')) usage(id, 2, 0);
};
const oldWindowPoint = (id) => sendUsage(id, { total: counts(1, 8253), last: counts(1) });
const previousCall = (id) => historicalCallPoint(id, 4);
const unresolvedRefinement = (id) => windowUsage(id, 5, mode.endsWith(':linked') ? 2 : 1);
const predecessorWindow = (id) => {
  if (mode.includes(':unlinked-start:')) {
    insidePair(id);
    refineWindow(id);
    windowUsage(id, 3);
    unresolvedRefinement(id);
    return;
  }
  if (mode.includes(':rejoin:')) return rejoinCalls(id);
  if (mode.includes(':marker-only:')) {
    if (mode.endsWith(':before')) oldWindowPoint(id);
    fullWindow(id);
    if (mode.endsWith(':after')) oldWindowPoint(id);
    return;
  }
  if (mode.endsWith(':with-old')) insidePair(id);
  refineWindow(id);
  windowUsage(id, 3);
  if (mode.endsWith(':late-old')) insidePair(id);
};
const repeatWorkPoint = (id) => {
  for (const n of [12, 8, 7]) usage(id, n);
  if (mode.endsWith(':before')) usage(id, 12);
  fullWindow(id);
  if (mode.endsWith(':after')) usage(id, 12);
};
const windowSequence = (id) => {
  for (const step of windowOrder)
    if (step === '0') fullWindow(id);
    else windowUsage(id, Number(step));
};
let result;
let compacted = false;
let historyConfig;
let expectToolSuccess = true;
createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line);
  if (process.argv[3] && !mode.startsWith('reply-json'))
    appendFileSync(
      process.argv[3],
      JSON.stringify(m, (key, value) => (key === 'http_headers' ? '[redacted]' : value)) + '\n',
    );
  if (m.method === 'initialize') send({ id: m.id, result: { userAgent: 'fixture' } });
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    historyConfig = m.params.config?.mcp_servers?.daddyloop_history;
    send({
      id: m.id,
      result: {
        thread: { id: threadId, ...(firstUsage && { path: process.argv[4] }) },
        ...(m.method === 'thread/resume' && m.params.initialTurnsPage && !mode.endsWith(':no-page')
          ? {
              initialTurnsPage: {
                ...(firstUsage && {
                  nextCursor: firstUsageLater && !firstUsagePrior ? 'older' : null,
                }),
                data: checkpointProducer
                  ? []
                  : [
                      {
                        id:
                          firstUsage && firstUsageLater && !firstUsagePrior
                            ? 'turn-prior-second'
                            : interveningTurn
                              ? 'turn-intervening'
                              : checkpointFourth
                                ? 'turn-third'
                                : checkpointSuccessor
                                  ? 'turn-second'
                                  : 'turn-fixture',
                        status:
                          !firstUsage || mode.includes(':after-completed')
                            ? 'completed'
                            : mode.includes(':after-failed')
                              ? 'failed'
                              : 'interrupted',
                      },
                    ],
              },
            }
          : {}),
      },
    });
    if (
      m.method === 'thread/resume' &&
      (sharedAbort || (resumedUsage && !resumedWithoutBaseline))
    ) {
      if (
        mode === 'shared-usage-abort-stale' ||
        mode === 'shared-usage-abort-in-flight' ||
        mode.endsWith(':stale')
      )
        usage('turn-fixture', 1);
      if (
        (!sharedOrder || sharedOrder === 'before-request') &&
        mode !== 'shared-usage-abort-in-flight'
      )
        usage('turn-fixture', 2);
      if (interveningTurn) usage('turn-intervening', 3);
      if (sharedOrder === 'refined') usage('turn-fixture', 3);
      if (sharedOrder === 'incompatible-before-request') usage('turn-fixture', 9);
    }
    if (m.method === 'thread/resume' && mode === 'shared-usage-intervening')
      usage('turn-fixture', 2);
    if (m.method === 'thread/resume' && resumedWindow) {
      if (windowOrder) windowSequence('turn-fixture');
      else {
        if (mode === 'window-resume-forward') fullWindow('turn-fixture');
        windowUsage('turn-fixture', 1);
        if (mode === 'window-resume-reverse') fullWindow('turn-fixture');
      }
    }
    if (m.method === 'thread/resume' && checkpointSuccessor && mode.includes(':gap-end:')) {
      if (mode.endsWith('-resume') && !mode.includes('-before-')) replayPredecessor('turn-second');
      if (mode.endsWith('merge-gap-after') || mode.endsWith('merge-gap-linked-after'))
        secondJoin('turn-second');
      if (mode.includes(':upgrade-')) {
        windowUsage('turn-second', 4, 0);
        windowUsage('turn-second', 5);
        if (
          mode.includes('upgrade-fork') ||
          mode.includes('upgrade-seen-fork') ||
          mode.includes('upgrade-ancient-fork')
        )
          gapFork('turn-second');
      }
      if (mode.endsWith(':repeat')) windowUsage('turn-second', 5);
      if (mode.endsWith(':fork-gap-after')) gapFork('turn-second');
      if (mode.endsWith(':linked')) windowUsage('turn-second', 6);
      if (mode.endsWith(':detached')) windowUsage('turn-second', 6, 2);
      if (mode.endsWith(':branch-late') || mode.endsWith(':branch-chain')) gapBranch('turn-second');
      if (mode.endsWith(':old-tail'))
        sendUsage('turn-second', {
          total: {
            ...counts(0, 9201),
            inputTokens: 710,
            cachedInputTokens: 177,
            outputTokens: 212,
          },
          last: counts(4, 600),
        });
    }
    if (m.method === 'thread/resume' && checkpointConsumer) {
      if (mode.includes(':unlinked-start:saved:')) unresolvedRefinement('turn-fixture');
      else if (mode.includes(':terminal-path:saved:')) {
        windowUsage('turn-fixture', 2);
        windowUsage('turn-fixture', 3);
        windowUsage('turn-fixture', 4, mode.endsWith(':fork') ? 3 : 1);
      } else if (mode.includes(':predecessor-window:stored:')) {
        if (mode.endsWith(':repeat')) insidePair('turn-fixture');
        sendUsage('turn-fixture', {
          total: { inputTokens: 410, cachedInputTokens: 102, outputTokens: 122, totalTokens: 8732 },
          last: counts(1),
        });
      } else if (mode.includes(':stored-copies:live')) insidePair('turn-fixture');
      else if (mode.endsWith(':live') && mode.includes(':history-copy:')) usage('turn-fixture', 1);
      else if (mode.includes(':live-copies:')) {
        usage('turn-fixture', 3);
        usage('turn-fixture', 4);
      } else if (mode.includes(':predecessor-window:')) predecessorWindow('turn-fixture');
      else if (refineReset && mode.includes(':saved-repeat:')) refineWindow('turn-fixture');
      else if (refineReset && mode.includes(':before:')) {
        usage('turn-fixture', 3);
        if (mode.includes(':double:')) usage('turn-fixture', 4);
      }
      if (
        knownZero ||
        mode.includes(':boundary-variants:') ||
        mode.includes(':stored-copies:isolated:bridge:') ||
        lateWindow ||
        windowGap ||
        oldWindowTail ||
        splitWindow ||
        mode.includes(':predecessor-window:') ||
        mode.includes(':history-copy:') ||
        mode.includes(':stored-copies:') ||
        mode.includes(':seen-call:') ||
        mode.includes(':live-copies:') ||
        mode.includes(':terminal-path:')
      )
        return;
      if (equalWindowTotals) windowUsage('turn-fixture', 1);
      if (mode.endsWith(':reverse') || zeroMarkerFirst) fullWindow('turn-fixture');
      if (mode.endsWith(':zero-last'))
        sendUsage('turn-fixture', { total: counts(3, 8585), last: counts(0) });
      else if (mode.endsWith(':missing-last'))
        sendUsage('turn-fixture', { total: counts(3, 8585) });
      else windowUsage('turn-fixture', 3, sharedZero && !priorNonzero ? 0 : 1);
      if (forwardsBoundary && mode.endsWith(':replay')) windowUsage('turn-fixture', 4);
      if (highBoundary && !mode.endsWith('high-control')) windowUsage('turn-fixture', 6);
      if (
        mode.endsWith(':late') ||
        sharedWindowPoint ||
        (sharedZero && !zeroMarkerFirst) ||
        forwardsBoundary
      )
        fullWindow('turn-fixture');
      if (reversedWindow) windowUsage('turn-fixture', 5);
    }
  }
  if (m.method === 'thread/inject_items')
    send(
      mode === 'policy-error'
        ? { id: m.id, error: { code: -32603, message: 'Policy update failed' } }
        : { id: m.id, result: {} },
    );
  if (m.method === 'thread/compact/start') {
    const id = 'compact-turn';
    send({ method: 'turn/started', params: { threadId, turn: { id, status: 'inProgress' } } });
    send({ id: m.id, result: {} });
    send({
      method: 'turn/completed',
      params: {
        threadId: 'unrelated',
        turn: { id, status: 'completed', items: [{ type: 'contextCompaction' }] },
      },
    });
    setTimeout(() => {
      const status = mode === 'compact-fails' ? 'failed' : 'completed';
      compacted = status === 'completed';
      send({
        method: 'item/completed',
        params: { threadId, turnId: id, item: { type: 'contextCompaction' } },
      });
      if (mode.startsWith('compact-usage-window-reset')) usage(id, 100);
      if (compactHandoff && mode.includes(':boundary-variants:')) {
        boundaryZeroVariants(id);
      } else if (compactHandoff && mode.includes(':stored-copies:isolated:')) {
        if (mode.includes(':bridge:')) bridgeHistory(id);
        else {
          if (mode.includes(':copy-origin:')) historicalCallPoint(id, 3);
          if (mode.includes(':incomparable-')) secondReplayStart(id);
          previousCall(id);
          refineWindow(id);
        }
      } else if (compactHandoff && mode.includes(':stored-copies:zero:')) {
        predecessorWindow(id);
        insidePair(id);
        insidePair(id, false, 0);
      } else if (compactHandoff && mode.includes(':seen-call:')) {
        previousCall(id);
        if (mode.includes(':both-seen:')) historicalCallPoint(id, 5);
        refineWindow(id);
      } else if (compactHandoff && mode.includes(':live-copies:')) {
        usage(id, 3);
        usage(id, 4);
      } else if (compactHandoff && mode.includes(':predecessor-window:')) {
        predecessorWindow(id);
      } else if (compactHandoff && refineReset) {
        if (!repeatRefinement) usage(id, 3);
        else if (mode.endsWith(':before')) refineWindow(id);
      } else if (compactHandoff) {
        if (
          !lateWindow &&
          !windowGap &&
          !splitWindow &&
          !directAfterMarker &&
          !mode.includes(':repeat-point:') &&
          !mode.includes(':interleaved-intervals:') &&
          !mode.includes(':disjoint-breakdown:')
        ) {
          if (!sharedWindowPoint && !sharedZero) {
            windowUsage(id, 1);
            windowUsage(id, 2);
          }
          if (zeroMarkerFirst) fullWindow(id);
          windowUsage(id, 3, sharedZero && !priorNonzero ? 0 : 1);
          if (
            windowOrder === 'before' ||
            reversedWindow ||
            sharedWindowPoint ||
            (sharedZero && !zeroMarkerFirst)
          )
            fullWindow(id);
          if (reversedWindow) windowUsage(id, 5);
        }
      } else if (mode.startsWith('compact-usage-window') && windowOrder) windowSequence(id);
      else if (mode.startsWith('compact-usage-window')) {
        if (!windowWithoutBaseline) fullWindow(id);
        if (mode === 'compact-usage-window-reset-old-replay') usage(id, 100);
        if (replayAfterWindowGrowth) {
          windowUsage(id, 1);
          fullWindow(id);
        }
      } else if (reviewCompaction) usage(id, 5);
      if (mode === 'compact-usage-stale') usage(id, 4);
      send({ method: 'turn/completed', params: { threadId, turn: { id, status } } });
    }, 40);
  }
  if (m.method === 'turn/start') {
    result = JSON.stringify({
      status: 'completed',
      summary: 'Verified callback ordering',
      checkedHead:
        mode === 'review-turn' || mode === 'review-compact' ? process.argv[4] : 'a'.repeat(40),
      question: null,
      verifiedCommentIds: [],
      disputedCommentIds: [],
    });
    if (firstUsage) {
      if (firstUsagePrior) {
        const rows = [
          ...(!firstUsageLater ? [{ type: 'session_meta', payload: { id: threadId } }] : []),
          { type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } },
          { type: 'turn_context', payload: { turn_id: turnId } },
        ];
        if (firstUsageCase === 'prior-measured') {
          // Codex can persist the measurement before daddyloop receives it.
          rows.push({
            type: 'token_usage_record',
            payload: { turn_id: turnId, usage: { total_tokens: 131 } },
          });
        }
        if (firstUsageCase === 'prior-completed' || firstUsageCase === 'prior-silent') {
          rows.push({ type: 'event_msg', payload: { type: 'token_count', info: null } });
        }
        appendFileSync(process.argv[4], rows.map((row) => JSON.stringify(row) + '\n').join(''));
        send({ id: m.id, result: { turn: { id: turnId } } });
        if (firstUsageCase === 'prior-completed') complete(turnId);
        if (firstUsageCase === 'prior-failed')
          send({
            method: 'turn/completed',
            params: { threadId, turn: { id: turnId, status: 'failed' } },
          });
        return;
      } else {
        send({ id: m.id, result: { turn: { id: turnId } } });
        send({
          id: 'first-usage-tool',
          method: 'item/tool/call',
          params: {
            threadId,
            turnId,
            callId: 'call-1',
            namespace: null,
            tool: 'read_review',
            arguments: {},
          },
        });
        if (firstUsageCase !== 'absent') {
          const sample = firstUsageCase === 'zero' ? counts(0) : { ...counts(1), outputTokens: 31 };
          sendUsage(turnId, { total: sample, last: sample });
          if (mode.includes(':repeat')) sendUsage(turnId, { total: sample, last: sample });
          if (firstUsageCase === 'two') {
            sendUsage(turnId, { total: { ...counts(2), outputTokens: 62 }, last: sample });
          }
        }
      }
      send({
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, delta: 'samples sent' },
      });
      if (mode.includes(':finish')) complete(turnId);
      return;
    }
    if (mode.startsWith('direct-usage:')) {
      send({ id: m.id, result: { turn: { id: turnId } } });
      if (mode.includes(':leading-reset:')) {
        if (mode.endsWith(':first')) fullWindow(turnId);
        usage(turnId, 1);
        if (mode.endsWith(':middle')) fullWindow(turnId);
        windowUsage(turnId, 2);
        windowUsage(turnId, 1);
      } else if (mode.includes(':direct-bridge:')) {
        usage(turnId, 7);
        if (mode.endsWith(':middle')) fullWindow(turnId);
        usage(turnId, 9);
        if (mode.endsWith(':last')) fullWindow(turnId);
      } else if (mode.includes(':repeat-point:')) {
        repeatWorkPoint(turnId);
      } else if (mode.includes(':interleaved-intervals:')) {
        interleavedUsage(turnId);
      } else if (mode.includes(':disjoint-breakdown:')) {
        if (mode.includes(':delayed-samples:'))
          await new Promise((resolve) => setTimeout(resolve, 1250));
        disjointBreakdown(turnId);
        if (process.argv[4]) {
          send({
            method: 'item/agentMessage/delta',
            params: { threadId, turnId, delta: 'samples before padding calls sent' },
          });
          while (!existsSync(process.argv[4]))
            await new Promise((resolve) => setTimeout(resolve, 10));
          const swapped = mode.includes('-swapped');
          paddingCall(turnId, swapped);
          if (mode.includes(':five-two-')) {
            send({
              method: 'item/agentMessage/delta',
              params: { threadId, turnId, delta: 'first padding call sent' },
            });
            while (!existsSync(process.argv[4] + '-second'))
              await new Promise((resolve) => setTimeout(resolve, 10));
            paddingCall(turnId, !swapped);
          }
        }
      } else if (mode.includes(':overlap:')) {
        windowUsage(turnId, 10);
        windowUsage(turnId, 12, 0);
        if (mode.endsWith(':middle')) fullWindow(turnId);
        windowUsage(turnId, 13, 2);
        windowUsage(turnId, 11, 0);
        if (mode.endsWith(':late')) fullWindow(turnId);
        windowUsage(turnId, 1);
        windowUsage(turnId, 2);
      } else if (mode.includes(':split-gap:')) {
        if (mode.endsWith(':first')) fullWindow(turnId);
        for (const n of [5, 4, 2, 1]) windowUsage(turnId, n);
        if (mode.endsWith(':last')) fullWindow(turnId);
      } else {
        if (mode.includes(':maximum')) usage(turnId, 12);
        usage(turnId, 7);
        usage(turnId, 9);
        if (mode.endsWith(':repeat')) for (const n of [12, 7, 9]) usage(turnId, n);
      }
      send({
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, delta: 'samples sent' },
      });
      return;
    }
    if (sharedAbort) {
      if (sharedOrder) {
        const insideCall = () =>
          sendUsage('turn-fixture', {
            total: {
              ...counts(0, 328),
              inputTokens: 250,
              cachedInputTokens: 60,
              outputTokens: 75,
            },
            last: counts(1),
          });
        const reversedWork = sharedOrder === 'incompatible-reversed-work';
        if (sharedOrder === 'in-flight') usage('turn-fixture', 2);
        if (sharedOrder === 'incompatible-before-first') usage('turn-fixture', 9);
        if (reversedWork) usage('turn-fixture', 4);
        if (sharedOrder === 'inside-call-before' || sharedOrder === 'inside-call-late-proof')
          insideCall();
        if (sharedOrder === 'inside-call-late-proof') sendUsage(turnId, { total: counts(3) });
        else
          usage(
            turnId,
            reversedWork
              ? 5
              : mode.includes(':echo:')
                ? 2
                : interveningTurn || sharedOrder === 'refined'
                  ? 4
                  : 3,
          );
        if (sharedOrder === 'after-sample') usage('turn-fixture', 2);
        send({ id: m.id, result: { turn: { id: turnId } } });
        if (!sharedOrder.startsWith('incompatible-') || sharedOrder === 'incompatible-after-first')
          usage('turn-fixture', 9);
        if (sharedOrder === 'inside-call-after') insideCall();
        if (sharedOrder === 'inside-call-late-proof') usage(turnId, 3);
        usage('unrelated-turn', 3);
        if (!mode.includes(':echo:')) usage(turnId, reversedWork ? 3 : 5);
        const signalSamplesSent = () =>
          send({
            method: 'item/agentMessage/delta',
            params: { threadId, turnId, delta: 'samples sent' },
          });
        if (sharedOrder === 'after-response')
          setTimeout(() => {
            usage('turn-fixture', 2);
            signalSamplesSent();
          }, 25);
        else signalSamplesSent();
        return;
      }
      if (mode === 'shared-usage-abort-in-flight') usage('turn-fixture', 2);
      usage(turnId, 2); // An unchanged counter can be emitted for the new turn.
      usage(turnId, 3);
      usage('turn-fixture', 9);
      send({ id: m.id, result: { turn: { id: turnId } } });
      usage(turnId, 9, 1, 'another-thread');
      usage(turnId, 3);
      setTimeout(() => usage(turnId, 5), 25);
      return;
    }
    if (mode.startsWith('early-usage-')) {
      usage(turnId, 1);
      usage(turnId, 2);
      if (mode === 'early-usage-finished')
        send({
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed' } },
        });
      send(
        mode === 'early-usage-rejected'
          ? { id: m.id, error: { code: -32602, message: 'Fixture rejected turn/start' } }
          : { id: m.id, result: { turn: { id: turnId } } },
      );
      return;
    }
    if (mode === 'reject-turn') {
      send({ id: m.id, error: { code: -32602, message: 'Fixture rejected turn/start' } });
      return;
    }
    if (
      (mode.startsWith('input-limit') || mode === 'published-review-history') &&
      m.params.input[0].text.length > 1_048_576
    ) {
      send({
        id: m.id,
        error: { code: -32602, message: 'Input exceeds the maximum length of 1048576 characters' },
      });
      return;
    }
    if (
      (mode.startsWith('compact-') || mode === 'review-compact') &&
      (!compacted || mode === 'compact-overflows-again')
    ) {
      send({ id: m.id, result: { turn: { id: turnId } } });
      if (overflowOrder.startsWith('high-direct-')) {
        usage(turnId, 104);
        usage(turnId, 100);
        if (overflowOrder.endsWith('-middle')) fullWindow(turnId);
        usage(turnId, 101);
        usage(turnId, 103);
        if (overflowOrder.endsWith('-last')) fullWindow(turnId);
      } else if (overflowOrder.startsWith('fresh-marker-')) {
        if (overflowOrder.endsWith('-early')) fullWindow(turnId);
        windowUsage(turnId, 1);
        windowUsage(turnId, 2);
        if (overflowOrder.endsWith('-late')) fullWindow(turnId);
      } else if (overflowOrder.startsWith('late-marker-')) {
        usage(turnId, 1);
        if (overflowOrder.endsWith('-early')) fullWindow(turnId);
        windowUsage(turnId, 2);
        if (overflowOrder.endsWith('-late')) fullWindow(turnId);
        windowUsage(turnId, 1);
      } else if (overflowOrder.startsWith('evidence-')) {
        const zero = overflowOrder.includes('-zero-');
        const reverse = overflowOrder.includes('-reverse-');
        usage(turnId, reverse ? 8 : 7);
        if (overflowOrder.endsWith('-middle')) fullWindow(turnId);
        if (zero) usage(turnId, 7, 0);
        else if (reverse) usage(turnId, 7);
        else {
          usage(turnId, 10);
          usage(turnId, 11);
        }
        if (overflowOrder.endsWith('-last')) fullWindow(turnId);
      } else if (overflowOrder) {
        const samples = overflowOrder.startsWith('chain-')
          ? [1, 2, 3]
          : overflowOrder.startsWith('high-')
            ? [100, 101, 102]
            : overflowOrder.startsWith('resumed-')
              ? [7, 8]
              : [1, 2];
        const last = overflowOrder.endsWith('-last');
        usage(turnId, samples[0]);
        if (!last) fullWindow(turnId);
        for (const n of overflowOrder.endsWith('-reversed')
          ? samples.slice(1).reverse()
          : samples.slice(1))
          usage(turnId, n);
        if (last) fullWindow(turnId);
      } else if (reviewCompaction) {
        if (mode !== 'compact-usage-only-second') usage(turnId, 1);
        fullWindow(turnId);
      }
      send({
        method: 'turn/completed',
        params: {
          threadId,
          turn: {
            id: turnId,
            status: 'failed',
            error: { codexErrorInfo: 'contextWindowExceeded' },
          },
        },
      });
      return;
    }
    if (mode === 'usage-limit' || mode === 'usage-limit-in-message') {
      send({ id: m.id, result: { turn: { id: turnId } } });
      send({
        method: 'turn/completed',
        params: {
          threadId,
          turn: {
            id: turnId,
            status: 'failed',
            error: {
              message: 'usageLimitExceeded',
              codexErrorInfo: mode === 'usage-limit' ? 'usageLimitExceeded' : 'other',
            },
          },
        },
      });
      return;
    }
    if (mode === 'exit') {
      process.exit(2);
    }
    if (mode === 'question') result = process.argv[4];
    if (mode.startsWith('reply-json')) result = process.argv[3];
    if (mode === 'malformed') result = 'Agent said done, but no valid structured result';
    if (mode === 'review-history' || mode === 'published-review-history') {
      try {
        const { url, http_headers } = historyConfig;
        const denied = await fetch(url);
        if (denied.status !== 403) throw new Error('Missing authentication check');
        const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
          import('@modelcontextprotocol/sdk/client/index.js'),
          import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
        ]);
        const client = new Client({ name: 'test-codex', version: '1' });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(url), {
            requestInit: { headers: http_headers },
          }),
        );
        try {
          const { tools } = await client.listTools();
          if (mode === 'review-history') {
            if (tools.length !== 1 || tools[0].name !== 'read_review_decisions')
              throw new Error('Expected exactly one read-only history tool');
            const response = await client.callTool({
              name: tools[0].name,
              arguments: JSON.parse(process.argv[4]),
            });
            if (response.isError) throw new Error('History lookup failed');
            result = JSON.stringify({ ...JSON.parse(result), summary: response.content[0].text });
          } else {
            if (!tools.some((tool) => tool.name === 'read_published_review'))
              throw new Error('Expected the read-only published review tool on a resumed thread');
            const preview = await client.callTool({
              name: 'check_review_coverage',
              arguments: { verifiedCommentIds: ['latest-0'] },
            });
            const coverage = JSON.parse(preview.content[0].text);
            if (coverage.total !== 18 || coverage.missingCount !== 17)
              throw new Error('Expected remaining findings across both publications');
            const found = [];
            async function record(publication, comment) {
              let offset = 0,
                json = '',
                count;
              do {
                const response = await client.callTool({
                  name: 'read_published_review',
                  arguments: { publication, offset, ...(comment === undefined ? {} : { comment }) },
                });
                const pageText = response.content[0].text;
                if (response.isError || Buffer.byteLength(pageText) > 4096)
                  throw new Error('Expected a bounded evidence page');
                const page = JSON.parse(pageText);
                count = page.commentCount;
                json += page.json;
                offset = page.nextOffset;
              } while (offset !== null);
              return { count, value: JSON.parse(json) };
            }
            for (let p = 0; p < 2; p++) {
              const summary = await record(p);
              for (let c = 0; c < summary.count; c++) {
                const { value } = await record(p, c);
                found.push({
                  id: value.id,
                  digest: createHash('sha256').update(value.body).digest('hex'),
                });
              }
            }
            result = JSON.stringify({ ...JSON.parse(result), summary: JSON.stringify(found) });
          }
        } finally {
          await client.close();
        }
      } catch (error) {
        send({ id: m.id, error: { code: -32603, message: String(error) } });
        return;
      }
    }
    if (mode === 'input-limit-sources') {
      try {
        const { url, http_headers } = historyConfig;
        const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
          import('@modelcontextprotocol/sdk/client/index.js'),
          import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
        ]);
        const client = new Client({ name: 'test-codex-sources', version: '1' });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(url), {
            requestInit: { headers: http_headers },
          }),
        );
        try {
          const { tools } = await client.listTools();
          if (!tools.some(({ name }) => name === 'read_source_review'))
            throw new Error('The active Codex thread cannot read source reviews');
          const expected = JSON.parse(process.argv[4]);
          if (process.argv[5] === 'check-coverage') {
            const coverage = await client.callTool({
              name: 'check_review_coverage',
              arguments: { verifiedCommentIds: expected.map(({ commentId }) => commentId) },
            });
            if (coverage.isError || JSON.parse(coverage.content[0].text).missingCount !== 0)
              throw new Error('Review coverage did not account for the verified source findings');
          }
          for (const { publication, commentId, digest } of expected) {
            const hash = createHash('sha256');
            let offset = 0;
            while (offset !== null) {
              const reply = await client.callTool({
                name: 'read_source_review',
                arguments: { publication, commentId, offset },
              });
              if (reply.isError) throw new Error('Reading source review failed');
              const page = JSON.parse(reply.content[0].text);
              hash.update(page.markdown);
              offset = page.nextOffset;
            }
            if (hash.digest('hex') !== digest) throw new Error('Source Markdown changed');
          }
        } finally {
          await client.close();
        }
      } catch (error) {
        send({ id: m.id, error: { code: -32603, message: String(error) } });
        return;
      }
    }
    if (mode === 'permission-error') {
      send({ id: m.id, result: { turn: { id: turnId } } });
      send({
        id: 'input-1',
        method: 'item/tool/requestUserInput',
        params: { threadId, turnId, questions: [] },
      });
    } else if (mode === 'tool' || mode === 'tool-grants' || mode === 'reply-json-refused-write') {
      const refusedWrite = mode === 'reply-json-refused-write';
      expectToolSuccess =
        !refusedWrite && (mode !== 'tool-grants' || m.params.sandboxPolicy.type !== 'readOnly');
      send({ id: m.id, result: { turn: { id: turnId } } });
      send({
        id: 'tool-1',
        method: 'item/tool/call',
        params: {
          threadId,
          turnId,
          callId: 'call-1',
          namespace: null,
          tool: refusedWrite ? 'set_summary' : 'read_review',
          arguments: refusedWrite ? { body: 'Unconfirmed' } : {},
        },
      });
    } else {
      // Notifications may be delivered before the turn/start response.
      const id = reviewCompaction ? 'turn-after-compact' : turnId;
      if (checkpointProducer) {
        if (mode.includes(':terminal-path:saved:')) {
          fullWindow(id);
          windowUsage(id, 1);
        } else if (mode.includes(':terminal-path:work-order:') || mode.includes(':gap-end:')) {
          if (mode.includes(':legacy-shortcut-') && !mode.includes('-plain-'))
            windowUsage(id, 5, 2);
          if (mode.includes(':self-reset-')) {
            if (mode.includes(':self-reset-new')) historicalCallPoint(id, 6);
            else if (
              !mode.includes(':self-reset-own-fork-') &&
              !mode.includes(':self-reset-lower-')
            )
              windowUsage(id, 6);
            if (mode.includes(':self-reset-historical-')) secondResetExit(id);
            if (mode.includes(':self-reset-lower-a-')) oldBranch(id);
            largeMarker(id);
            sendUsage(id, { total: counts(1, 16515), last: counts(1) });
            sendUsage(id, { total: counts(2, 16646), last: counts(1) });
          } else {
            if (mode.includes(':replay-new')) historicalCallPoint(id, 6);
            else if (mode.includes(':replay-')) windowUsage(id, 6);
            if (
              mode.endsWith(':owner-old') ||
              mode.includes(':legacy-owner-a') ||
              mode.includes(':legacy-return-a-')
            )
              oldBranch(id);
            if (mode.includes(':legacy-return-a-')) returnBranch(id);
            if (mode.includes(':gap-end:tail-') || mode.endsWith(':old-tail')) insidePair(id);
            refineWindow(id);
            if (mode.includes(':gap-end:tail-') || mode.endsWith(':old-tail')) windowUsage(id, 3);
          }
        } else if (mode.includes(':boundary-variants:')) {
          boundaryZeroVariants(id);
        } else if (mode.includes(':stored-copies:isolated:')) {
          if (mode.includes(':bridge:')) bridgeHistory(id);
          else {
            if (mode.includes(':copy-origin:')) historicalCallPoint(id, 3);
            if (mode.includes(':incomparable-')) secondReplayStart(id);
            previousCall(id);
            refineWindow(id);
          }
        } else if (
          mode.includes(':stored-copies:') ||
          mode.includes(':predecessor-window:stored:') ||
          mode.includes(':unlinked-start:saved:')
        ) {
          insidePair(id);
          if (mode.includes(':stored-copies:zero:')) insidePair(id, false, 0);
          if (mode.includes(':stored-copies:missing-last:')) insidePair(id, false, null);
          refineWindow(id);
          windowUsage(id, 3);
        } else if (mode.includes(':seen-call:')) {
          if (!mode.includes(':control')) previousCall(id);
          if (mode.includes(':both-seen:')) historicalCallPoint(id, 5);
          refineWindow(id);
        } else if (knownZero) {
          if (!mode.includes(':inferred:')) usage(id, 1);
          sendUsage(id, {
            total: counts(2),
            ...(mode.includes(':missing:')
              ? {}
              : { last: counts(mode.includes(':inferred:') ? 1 : 0) }),
          });
        } else {
          if (highBoundary) {
            windowUsage(id, 6);
            fullWindow(id);
          }
          windowUsage(id, 1);
          windowUsage(id, 2);
          windowUsage(id, 3);
          if (mode.endsWith(':before') || mode.includes(':crash-') || reversedWindow)
            fullWindow(id);
        }
      }
      if (checkpointFourth) {
        windowUsage(id, 8);
        windowUsage(id, 9);
      } else if (checkpointSuccessor) {
        const first =
          mode.includes(':successor-fork-') || mode.includes(':successor-chain-')
            ? 6
            : mode.includes(':gap-end:') || mode.endsWith(':rejoin-next')
              ? 7
              : mode.endsWith(':rejoined')
                ? 6
                : mode.endsWith(':unproven-reset')
                  ? 10
                  : mode.endsWith(':high')
                    ? 7
                    : mode.endsWith(':zero')
                      ? 4
                      : 5;
        if (mode.endsWith('-during')) {
          send({ id: m.id, result: { turn: { id } } });
          windowUsage(id, first);
          replayPredecessor('turn-second');
          windowUsage(id, first + 1);
          complete(id);
          return;
        }
        windowUsage(id, first);
        windowUsage(id, first + 1);
        if (mode.includes(':successor-fork-'))
          sendUsage(id, {
            total: {
              inputTokens: 650,
              cachedInputTokens: 163,
              outputTokens: 195,
              totalTokens: 9040,
            },
            last: { inputTokens: 150, cachedInputTokens: 38, outputTokens: 45, totalTokens: 193 },
          });
      } else if (checkpointConsumer || compactHandoff) {
        if (mode.includes(':self-reset-')) {
          if (!mode.endsWith('-late')) fullWindow(id);
          for (const n of [1, 2, 3, 4, 5]) windowUsage(id, n);
          if (mode.includes(':self-reset-own-fork-')) {
            windowUsage(id, 6);
            secondResetExit(id);
          }
          if (mode.includes(':self-reset-lower-b-')) oldBranch(id);
          if (mode.endsWith('-late')) fullWindow(id);
        } else if (mode.includes(':legacy-shortcut-') || mode.includes(':legacy-zero-end-')) {
          const zeroEnd = mode.includes(':legacy-zero-end-');
          windowUsage(id, 3, zeroEnd ? 1 : 0);
          windowUsage(id, 4);
          windowUsage(id, 5, zeroEnd ? 0 : 1);
          if (!zeroEnd) windowUsage(id, 6);
        } else if (mode.includes(':legacy-owner-') || mode.includes(':legacy-return-')) {
          windowUsage(id, 3, 0);
          windowUsage(id, 4);
          windowUsage(id, 5);
        } else if (mode.includes(':gap-end:owner-')) {
          windowUsage(id, 3);
          windowUsage(id, 4);
          windowUsage(id, 6);
        } else if (mode.includes(':gap-end:')) {
          if (!mode.includes(':gap-end:tail-') && !mode.endsWith(':old-tail')) windowUsage(id, 3);
          windowUsage(id, 5);
          if (mode.includes(':gap-end:tail-') || mode.endsWith(':old-tail')) windowUsage(id, 6);
          if (mode.includes(':replay-')) windowUsage(id, 4);
          if (mode.includes(':replay-variant-')) {
            if (mode.endsWith(':copy-first')) windowUsage(id, 6);
            sendUsage(id, {
              total: counts(6, 8978),
              last: { inputTokens: 40, cachedInputTokens: 10, outputTokens: 12, totalTokens: 52 },
            });
            if (mode.endsWith(':copy-last')) windowUsage(id, 6);
          }
          if (mode.includes(':upgrade-seen-')) windowUsage(id, 4, 0);
          if (mode.includes('-before-') && mode.includes(':replay-')) replayPredecessor(id);
          if (mode.includes(':merge-gap-')) {
            windowUsage(id, 4, mode.includes(':merge-gap-linked-') ? 1 : 0);
            joinPoint(id);
            if (mode.endsWith('merge-gap-before') || mode.endsWith('merge-gap-linked-before'))
              secondJoin(id);
            windowUsage(id, 6);
          }
          if (mode.endsWith(':branch-early')) gapBranch(id);
          if (mode.includes(':fork-gap-')) windowUsage(id, 4, 0);
          if (mode.endsWith(':fork-gap-before')) gapFork(id);
        } else if (mode.includes(':late-edge:')) {
          windowUsage(id, 3);
          windowUsage(id, 4);
          if (mode.endsWith(':before')) windowUsage(id, 4, 2);
          windowUsage(id, 5);
          if (mode.endsWith(':after')) windowUsage(id, 4, 2);
        } else if (mode.includes(':terminal-path:work-order:')) {
          const order = mode.includes(':reverse:') ? [5, 4, 3] : [3, 4, 5];
          for (const n of order) windowUsage(id, n, n === 5 && mode.endsWith(':fork') ? 3 : 1);
        } else if (mode.includes(':terminal-path:saved:')) {
          fullWindow(id);
          windowUsage(id, 5);
          windowUsage(id, 6);
        } else if (mode.includes(':terminal-path:')) {
          if (!mode.includes(':late:')) fullWindow(id);
          for (const n of [1, 2, 3]) windowUsage(id, n);
          windowUsage(
            id,
            4,
            mode.endsWith(':chain') || mode.endsWith(':terminal-path:fourth') ? 1 : 3,
          );
          if (mode.endsWith(':terminal-path:fourth')) windowUsage(id, 5);
          if (mode.includes(':rejoin:')) {
            for (const last of mode.endsWith(':reverse') ? [1, 2] : [2, 1])
              windowUsage(id, 5, last);
            if (mode.endsWith(':extend')) windowUsage(id, 6);
          }
          if (mode.includes(':late:')) fullWindow(id);
        } else if (mode.includes(':predecessor-window:')) {
          fullWindow(id);
          const first =
            mode.includes(':stored:') ||
            mode.includes(':rejoin:') ||
            mode.includes(':unlinked-start:')
              ? 6
              : mode.includes(':marker-only:')
                ? 2
                : 5;
          windowUsage(id, first);
          windowUsage(id, first + 1);
          if (mode.endsWith(':after-start')) {
            send({ id: m.id, result: { turn: { id } } });
            setTimeout(() => {
              insidePair(checkpointConsumer ? 'turn-fixture' : 'compact-turn');
              complete(id);
            }, 25);
            return;
          }
        } else if (mode.includes(':disjoint-breakdown:')) {
          disjointBreakdown(id);
        } else if (mode.includes(':interleaved-intervals:')) {
          interleavedUsage(id);
        } else if (mode.includes(':boundary-variants:')) {
          const variants = mode.endsWith(':zero-only')
            ? [0, 0]
            : mode.endsWith(':reverse')
              ? [0, 1]
              : [1, 0];
          if (mode.endsWith(':missing-last')) sendUsage(id, { total: counts(2) });
          for (const last of variants) usage(id, 2, last);
          if (mode.includes(':cancel-')) {
            send({ id: m.id, result: { turn: { id } } });
            send({
              method: 'item/agentMessage/delta',
              params: { threadId, turnId: id, delta: 'samples sent' },
            });
            return;
          }
        } else if (mode.includes(':stored-copies:')) {
          if (mode.endsWith('marker') || mode.endsWith('legacy'))
            sendUsage(id, {
              modelContextWindow: 16384,
              total: counts(0, 16384),
              last: counts(0, 16384),
            });
          if (mode.includes(':isolated:')) {
            if (mode.includes(':bridge:')) {
              if (!mode.endsWith('copy-first')) largeMarker(id);
              sendUsage(id, { total: counts(1, 16515), last: counts(1) });
              if (mode.endsWith('copy-first')) largeMarker(id);
              sendUsage(id, { total: counts(2, 16646), last: counts(1) });
              if (mode.endsWith('two-calls'))
                sendUsage(id, { total: counts(3, 16777), last: counts(1) });
            } else {
              if (mode.includes(':incomparable-')) {
                if (compactHandoff) windowUsage(id, 2, 0);
                const first = () => {
                  historicalCallPoint(id, 3);
                  windowUsage(id, 4);
                };
                const second = () => {
                  secondReplayStart(id);
                  sendUsage(id, {
                    total: {
                      inputTokens: 460,
                      cachedInputTokens: 90,
                      outputTokens: 114,
                      totalTokens: 8761,
                    },
                    last: counts(1),
                  });
                };
                const tail = () =>
                  sendUsage(id, {
                    total: counts(6, 8978),
                    last: mode.includes(':exact-first:')
                      ? counts(2)
                      : mode.includes(':exact-second:')
                        ? {
                            inputTokens: 140,
                            cachedInputTokens: 60,
                            outputTokens: 66,
                            totalTokens: 217,
                          }
                        : counts(0),
                  });
                const secondFirst = mode.includes(':second-first:');
                const between = mode.includes(':tail-between');
                (secondFirst ? second : first)();
                if (between) tail();
                (secondFirst ? first : second)();
                if (
                  !mode.includes(':no-tail:') &&
                  (!between || mode.includes(':tail-between-repeat'))
                )
                  tail();
              } else if (mode.includes(':copy-origin:')) {
                if (compactHandoff && !mode.includes(':gap-')) windowUsage(id, 2, 0);
                if (mode.includes(':short-before:')) prefixCall(id);
                if (mode.includes(':gap-echo-first:')) windowUsage(id, 2);
                if (mode.includes(':gap-')) prefixCall(id);
                if (mode.includes(':gap-bridged:'))
                  sendUsage(id, {
                    total: counts(3, 8585),
                    last: {
                      inputTokens: 60,
                      cachedInputTokens: 15,
                      outputTokens: 18,
                      totalTokens: 79,
                    },
                  });
                else if (mode.includes(':own-bridge:')) windowUsage(id, 3);
                else historicalCallPoint(id, 3);
                if (mode.includes(':interior-early')) windowUsage(id, 5, 0);
                const positive = () => windowUsage(id, 4, mode.includes(':direct:') ? 2 : 1);
                if (mode.includes(':positive-first:')) positive();
                windowUsage(id, 4, 0);
                previousCall(id);
                if (!mode.includes(':positive-first:')) positive();
                if (mode.includes(':short-between:')) prefixCall(id);
                if (mode.includes(':interior-before:')) windowUsage(id, 5, 0);
                if (mode.includes(':interior-')) windowUsage(id, 7, 0);
                if (mode.includes(':interior-after:') || mode.includes(':interior-early-repeat:'))
                  windowUsage(id, 5, 0);
                if (mode.includes(':extend-cumulative:')) windowUsage(id, 5, 0);
                if (mode.includes(':extend-exact:')) windowUsage(id, 5);
                if (mode.includes(':extend-short-')) {
                  if (mode.includes(':extend-short-bridged:'))
                    sendUsage(id, {
                      total: {
                        inputTokens: 460,
                        cachedInputTokens: 115,
                        outputTokens: 138,
                        totalTokens: 8795,
                      },
                      last: {
                        inputTokens: 60,
                        cachedInputTokens: 15,
                        outputTokens: 18,
                        totalTokens: 79,
                      },
                    });
                  sendUsage(id, {
                    total: counts(5, 8847),
                    last: {
                      inputTokens: 40,
                      cachedInputTokens: 10,
                      outputTokens: 12,
                      totalTokens: 52,
                    },
                  });
                }
                if (mode.includes(':short-after:')) prefixCall(id);
                if (mode.includes(':gap-echo-last:')) windowUsage(id, 2);
              } else if (mode.includes(':positive-')) {
                // In the continuation, explicitly observe the starting point.
                if (compactHandoff) windowUsage(id, 2, 0);
                const reports = [
                  () => windowUsage(id, 4, 2),
                  () => windowUsage(id, 4, 0),
                  () => previousCall(id),
                ];
                for (const index of /:positive-([012]{3}):/.exec(mode)[1]) reports[Number(index)]();
              } else {
                if (mode.includes(':reverse-zero:')) windowUsage(id, 4, 0);
                previousCall(id);
                if (mode.includes(':own-zero:') && !mode.includes(':reverse-zero:'))
                  windowUsage(id, 4, 0);
              }
              if (mode.endsWith('marker-late')) largeMarker(id);
            }
          } else if (!mode.endsWith(':control')) {
            const last = mode.includes(':missing-last:') ? null : mode.includes(':zero:') ? 0 : 1;
            insidePair(id, false, last);
          }
          if (mode.includes(':cancel-')) {
            send({ id: m.id, result: { turn: { id } } });
            send({
              method: 'item/agentMessage/delta',
              params: { threadId, turnId: id, delta: 'samples sent' },
            });
            return;
          }
        } else if (mode.includes(':seen-call:')) {
          if (mode.includes(':both-seen:')) {
            if (mode.endsWith(':bridged')) windowUsage(id, 3);
            if (mode.includes(':prefix-') && mode.endsWith('-first')) prefixCall(id);
            const outer = () => windowUsage(id, 6, mode.includes(':outer:span') ? 0 : 4);
            const outerFirst = mode.endsWith('-first') || mode.endsWith('-first-extend');
            if (mode.includes(':outer:') && outerFirst) outer();
            for (const n of mode.endsWith('reverse') ? [5, 4] : [4, 5]) windowUsage(id, n);
            if (mode.includes(':outer:') && !outerFirst) outer();
            if (mode.endsWith('-extend')) windowUsage(id, 7);
            if (mode.endsWith('-repeat')) {
              windowUsage(id, 4);
              windowUsage(id, 5);
              outer();
            }
            if (mode.includes(':prefix-') && mode.endsWith('-last')) prefixCall(id);
          } else {
            if (mode.endsWith(':reverse') || mode.endsWith('cancel-reverse')) windowUsage(id, 4);
            windowUsage(id, 3);
            if (mode.endsWith(':echo')) previousCall(id);
            else if (!mode.endsWith('reverse')) windowUsage(id, 4);
          }
          if (mode.includes(':cancel-')) {
            send({ id: m.id, result: { turn: { id } } });
            send({
              method: 'item/agentMessage/delta',
              params: { threadId, turnId: id, delta: 'samples sent' },
            });
            return;
          }
        } else if (mode.includes(':history-copy:')) {
          if (mode.endsWith(':early')) usage(id, 1);
          usage(id, 3);
          if (mode.endsWith(':late') || mode.endsWith(':cancel-late') || mode.endsWith(':live'))
            usage(id, 1);
          if (mode.includes(':cancel-')) {
            send({ id: m.id, result: { turn: { id } } });
            send({
              method: 'item/agentMessage/delta',
              params: { threadId, turnId: id, delta: 'samples sent' },
            });
            return;
          }
        } else if (mode.includes(':live-copies:')) {
          if (!mode.endsWith(':plain')) fullWindow(id);
          if (mode.endsWith(':zero')) {
            usage(id, 4);
            usage(id, 4, 0);
          } else {
            usage(id, 3);
            usage(id, 4);
            if (mode.endsWith(':own')) usage(id, 5);
          }
        } else if (mode.includes(':repeat-point:')) {
          repeatWorkPoint(id);
        } else if (refineReset) {
          if (mode.includes(':refined-boundary:')) {
            if (mode.endsWith(':zero') || mode.endsWith(':copies')) {
              fullWindow(id);
              if (mode.endsWith(':zero')) {
                usage(id, 4);
                usage(id, 4, 0);
              } else {
                usage(id, 3);
                usage(id, 4);
              }
            } else {
              usage(id, 5);
              if (mode.endsWith(':echo') || mode.endsWith(':before-marker')) usage(id, 3);
              if (mode.endsWith('-marker')) fullWindow(id);
              if (mode.endsWith(':after-marker')) usage(id, 3);
            }
          } else if (mode.includes(':double:')) {
            if (mode.includes(':request:')) {
              usage('turn-fixture', 3);
              usage('turn-fixture', 4);
            }
            usage(id, 5);
            fullWindow(id);
            if (mode.endsWith(':echo')) usage(id, 3);
            if (mode.includes(':after:')) {
              send({ id: m.id, result: { turn: { id } } });
              setTimeout(() => {
                usage('turn-fixture', 3);
                usage('turn-fixture', 4);
                complete(id);
              }, 25);
              return;
            }
          } else if (mode.includes(':saved-repeat:')) {
            if (mode.endsWith(':first')) fullWindow(id);
            windowUsage(id, 3);
            windowUsage(id, 4);
            if (mode.endsWith(':last')) fullWindow(id);
          } else if (repeatRefinement) {
            if (mode.endsWith(':request')) refineWindow('compact-turn');
            fullWindow(id);
            windowUsage(id, 3);
            windowUsage(id, 4);
            if (mode.endsWith(':after-work')) refineWindow('compact-turn');
          } else {
            if (mode.endsWith(':first')) fullWindow(id);
            usage(id, 4);
            if (mode.endsWith(':last')) fullWindow(id);
            if (mode.includes(':after:')) {
              send({ id: m.id, result: { turn: { id } } });
              setTimeout(() => {
                usage('turn-fixture', 3);
                complete(id);
              }, 25);
              return;
            }
          }
        } else if (
          oldWindowTail &&
          (mode.includes(':incompatible-breakdown:') ||
            mode.includes(':inside-call:') ||
            mode.includes(':shared-total:') ||
            mode.includes(':exact-boundary:'))
        ) {
          usage(id, 100);
          if (mode.endsWith(':late')) fullWindow(id);
          if (mode.includes(':exact-boundary:')) {
            windowUsage(id, 3);
            windowUsage(id, 2);
          } else if (mode.includes(':inside-call:') || mode.includes(':shared-total:')) {
            insidePair(id, mode.includes(':shared-total:'));
          } else {
            sendUsage(id, { total: counts(64, 8601), last: counts(1) });
            sendUsage(id, { total: counts(63, 8470), last: counts(1) });
          }
          if (mode.endsWith(':early')) fullWindow(id);
          for (const n of [1, 2, 3]) windowUsage(id, n);
        } else if (oldWindowTail && mode.includes(':unproven-reset:')) {
          if (mode.endsWith(':first')) fullWindow(id);
          usage(id, 7);
          if (mode.endsWith(':middle')) fullWindow(id);
          usage(id, 8);
        } else if (oldWindowTail && mode.includes(':cross-origin:')) {
          usage(id, 100);
          if (mode.endsWith(':late')) fullWindow(id);
          sendUsage(id, { total: counts(9, 8384), last: counts(1) });
          sendUsage(id, { total: counts(8, 8253), last: counts(1) });
          if (mode.endsWith(':early')) fullWindow(id);
          for (const n of [1, 2, 3]) windowUsage(id, n);
        } else if (oldWindowTail) {
          if (mode.includes(':gap:')) {
            usage(id, 12);
            if (mode.endsWith(':late')) fullWindow(id);
            usage(id, 8);
          } else {
            usage(id, 8);
            if (mode.endsWith(':late')) fullWindow(id);
          }
          usage(id, 7);
          if (mode.endsWith(':early')) fullWindow(id);
          for (const n of [1, 2, 3]) windowUsage(id, n);
        } else if (splitWindow) {
          usage(id, 7);
          usage(id, 8);
          fullWindow(id);
          windowUsage(id, 1);
          windowUsage(id, 2);
          if (mode.endsWith(':extra')) windowUsage(id, 3);
          if (mode.endsWith(':repeat')) windowUsage(id, 2);
        } else if (directAfterMarker && mode.includes(':bridge:')) {
          usage(id, 7);
          if (mode.endsWith(':middle')) fullWindow(id);
          usage(id, 9);
          if (mode.endsWith(':last')) fullWindow(id);
        } else if (directAfterMarker) {
          if (!mode.endsWith(':pair')) usage(id, 7);
          fullWindow(id);
          usage(id, 10);
          if (mode.endsWith(':interleaved')) windowUsage(id, 1);
          usage(id, 12);
          if (mode.endsWith(':new-last')) windowUsage(id, 1);
        } else if (knownZero && mode.includes(':positive:')) {
          const markerFirst = mode.includes(':marker-first:');
          if (markerFirst) fullWindow(id);
          if (!mode.endsWith(':only-replay')) usage(id, 3);
          if (!markerFirst) fullWindow(id);
          if (mode.endsWith(':replay') || mode.endsWith(':only-replay')) {
            usage(id, 1);
            usage(id, 2, 0);
          }
          if (mode.endsWith(':growth')) usage(id, 4);
        } else if (knownZero) {
          const order = mode.includes(':echo')
            ? [0, 0]
            : mode.endsWith(':reverse')
              ? [0, 1]
              : [1, 0];
          for (const last of order) usage(id, 2, last);
          if (mode.endsWith(':marker')) fullWindow(id);
        } else if (lateWindow) {
          windowUsage(id, 2);
          if (mode.endsWith(':middle')) fullWindow(id);
          windowUsage(id, 3);
          windowUsage(id, 1);
          if (mode.endsWith(':last')) fullWindow(id);
        } else if (windowGap) {
          windowUsage(id, 3);
          if (mode.endsWith(':middle')) fullWindow(id);
          windowUsage(id, 5);
          windowUsage(id, 6);
          if (mode.endsWith(':last')) fullWindow(id);
        } else if (sharedZero) {
          if (mode.endsWith(':early')) windowUsage(id, 3, 0);
          if (zeroPair || mode.endsWith(':echo')) {
            const calls = mode.endsWith(':reverse-transition') ? [0, 1] : [1, zeroPair ? 0 : 1];
            for (const last of calls) windowUsage(id, 3, last);
          } else {
            windowUsage(id, 5);
            if (mode.endsWith(':late-copy')) windowUsage(id, 3, 0);
          }
        } else if (forwardsBoundary) {
          windowUsage(id, 3);
          windowUsage(id, 4);
          if (mode.endsWith('high-linked')) windowUsage(id, 5);
          if (highBoundary) windowUsage(id, 6);
          if (mode.endsWith('high-zero')) windowUsage(id, 6, 0);
        } else if (reversedWindow) {
          windowUsage(id, 6);
          if (mode.endsWith(':between')) fullWindow(id);
          windowUsage(id, 4);
          if (mode.endsWith(':after')) fullWindow(id);
        } else {
          const directShared = mode.includes(':direct-shared:');
          if (mode.endsWith(':maximum')) windowUsage(id, 7);
          if (equalWindowTotals || mode.endsWith(':first-point') || directShared)
            windowUsage(id, 3);
          if (!directShared) windowUsage(id, 4);
          if (compactHandoff && windowOrder === 'late') fullWindow(id);
          windowUsage(id, 5);
          if (mode.endsWith(':late-point')) windowUsage(id, 3);
        }
      }
      if (resumedWindow) {
        windowUsage(id, windowOrder ? 3 : 2);
        windowUsage(id, windowOrder ? 4 : 3);
      }
      if (!compactHandoff && mode.startsWith('compact-usage-window') && windowOrder) {
        windowUsage(id, 3);
        windowUsage(id, 4);
      } else if (!compactHandoff && mode.startsWith('compact-usage-window')) {
        if (mode.endsWith('-repeat')) fullWindow(id);
        if (!replayAfterWindowGrowth) windowUsage(id, 1);
        if (
          mode === 'compact-usage-window-no-baseline-repeat' ||
          mode.startsWith('compact-usage-window-no-baseline-late')
        )
          fullWindow(id);
        if (mode.startsWith('compact-usage-window-reset') || windowWithoutBaseline)
          windowUsage(id, 2);
        if (mode === 'compact-usage-window-no-baseline-late-more') windowUsage(id, 3);
      } else if (!compactHandoff && reviewCompaction && mode !== 'compact-usage-only-first')
        usage(id, 6);
      complete(id);
      send({ id: m.id, result: { turn: { id } } });
    }
  }
  if (m.id === 'tool-1' && m.result) {
    if (m.result.success !== expectToolSuccess || m.result.contentItems[0].type !== 'inputText')
      process.exit(3);
    complete();
  }
  if (m.id === 'input-1') {
    if (JSON.stringify(m.result) !== '{"answers":{}}') process.exit(3);
    send({
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status: 'failed' } },
    });
  }
});
function complete(id = turnId) {
  if (mode === 'shared-usage-complete') {
    for (const count of [1, 2, 1, 2]) usage(turnId, count);
  }
  if (mode === 'shared-usage-intervening') usage(turnId, 3);
  if (mode === 'zero-usage') usage(turnId, 0, 0);
  if (mode === 'resumed-usage-zero') usage(turnId, 2, 0);
  if (mode === 'resumed-usage-echo') usage(turnId, 2);
  if (resumedWithoutBaseline) {
    usage(turnId, 2);
    usage(turnId, 2, mode.endsWith('-zero') ? 0 : 1);
  }
  if (mode.startsWith('usage-without-baseline')) {
    const sequences = {
      reversed: [[8], [7]],
      echo: [[7], [7]],
      bridged: [[9], [7], [8]],
      'gap-forward': [[7], [8], [10]],
      'gap-reverse': [[10], [8], [7]],
      disjoint: [[12], [11], [8], [7]],
      'late-link': [[8], [9, 0], [7], [9]],
      'early-link': [[8], [9], [9, 0], [7]],
    };
    const order = mode.slice('usage-without-baseline-'.length);
    for (const [count, last] of sequences[order] ?? [[7], [7], [8]]) usage(turnId, count, last);
  }
  if (mode === 'messages') {
    for (const item of [
      {
        type: 'agentMessage',
        id: 'comment-1',
        phase: 'commentary',
        text: 'Checking the implementation.',
      },
      {
        type: 'commandExecution',
        id: 'command-1',
        command: 'tail logs',
        aggregatedOutput: 'PRIVATE COMMAND OUTPUT',
      },
      { type: 'reasoning', id: 'reason-1', content: 'PRIVATE REASONING' },
    ])
      send({ method: 'item/completed', params: { threadId, turnId, item } });
  }
  send({
    method: 'item/completed',
    params: {
      threadId,
      turnId: id,
      item: { type: 'agentMessage', text: result, phase: 'final_answer' },
    },
  });
  send({
    method: 'turn/completed',
    params: { threadId, turn: { id, status: 'completed' } },
  });
  if (mode === 'shared-usage-complete') usage(turnId, 9);
}
