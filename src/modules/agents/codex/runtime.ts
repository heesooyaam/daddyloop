import { quotaExhausted, quotaWaitReason } from '../../../core/agent-quota.js';
import { startReviewHistory } from './review-history.js';
import { sourceReviewTool } from '../../../runtime/review-sources.js';
import { coverageTool } from '../../../core/review-coverage.js';
import { publishedReviewTool, reviewDecisionTool } from '../../../core/review-decisions.js';
import { codexExecutable } from './executable.js';
import { z } from 'zod';
import { CodexConnection, type RpcMessage } from './protocol.js';
import { hasUnmeasuredOrigin } from './rollout-usage.js';
import {
  resultSchema,
  runEnvironment,
  executionInstructions,
  taskSession,
  type AgentRuntime,
  type AgentInput,
  type SessionInput,
  type SessionRuntime,
} from '../../../runtime/agent.js';
import { dynamicTools } from '../../../core/broker.js';
import { AppError, type AgentResult, type RunTurnUsage } from '../../../core/types.js';
import { redact } from '../../../core/security.js';
import { type Executable } from '../../../runtime/executable.js';
import type { Store } from '../../../core/store.js';
import {
  advanceUsageBaseline,
  boundarySaw,
  countsKey,
  countsRegressed,
  parseUsage,
  restoreUsageBoundary,
  selectUsageBoundary,
  serializeUsageBoundary,
  tightenUsageLimit,
  sameCounts,
  trackUsage,
  workBoundaryLimit,
  type UsageBoundary,
  type UsageSnapshot,
} from './turn-usage.js';

interface UsageCheckpoint {
  turnId: string;
  baseline: UsageBoundary;
}
interface ResumeTurnPage {
  data: { id: string; status: string }[];
  nextCursor?: string | null;
}
interface ResumedThread {
  thread?: { id: string; path?: string | null; forkedFromId?: string | null };
  initialTurnsPage?: ResumeTurnPage | null;
}

const checkpointKey = (threadId: string) => 'codex.reviewUsage:' + threadId;

// compact/start acknowledges scheduling. Only the compaction turn can confirm completion.
async function compactThread(rpc: CodexConnection, threadId: string, interrupted: Promise<void>) {
  let onMessage!: (message: RpcMessage) => void;
  const finished = new Promise<string>((resolve, reject) => {
    let started: string | undefined;
    let compactTurn: string | undefined;
    onMessage = ({ method, params }) => {
      if (params?.threadId !== threadId) return;
      const turn = params.turn as
        { id: string; status: string; items?: { type: string }[] } | undefined;
      if (method === 'turn/started' && turn) started = turn.id;
      if (
        (method === 'item/started' || method === 'item/completed') &&
        (params.item as { type?: string } | undefined)?.type === 'contextCompaction'
      )
        compactTurn = String(params.turnId);
      if (method !== 'turn/completed' || !turn) return;
      if (turn.status !== 'completed' && (turn.id === compactTurn || turn.id === started))
        reject(
          new AppError('context_window_exceeded', 'Codex could not compact the review thread.'),
        );
      else if (
        turn.status === 'completed' &&
        (turn.id === compactTurn || turn.items?.some((item) => item.type === 'contextCompaction'))
      )
        resolve(turn.id);
    };
    rpc.on('message', onMessage);
  });
  try {
    const result = await Promise.race([
      Promise.all([rpc.request('thread/compact/start', { threadId }), finished]),
      interrupted,
    ]);
    return result?.[1];
  } catch (error) {
    if (error instanceof AppError && error.code === 'codex_rpc')
      throw new AppError(
        'context_window_exceeded',
        'Codex rejected compaction of the review thread.',
      );
    throw error;
  } finally {
    rpc.off('message', onMessage);
  }
}

export class CodexRuntime implements AgentRuntime, SessionRuntime {
  constructor(
    private options: {
      executable?: Executable;
      args?: string[];
      model?: string;
      timeoutMs?: number;
      usageStore?: Pick<Store, 'setting' | 'setSetting'>;
    } = {},
  ) {}
  async run(input: AgentInput): Promise<AgentResult> {
    const session = taskSession(input);
    const executable = codexExecutable(this.options.executable);
    const deadline = Date.now() + (this.options.timeoutMs ?? 20 * 60 * 1000);
    let threadId = session.threadId;
    const onSession: SessionInput['onSession'] = (...args) => {
      threadId = args[0];
      session.onSession(...args);
    };
    try {
      // Codex saves dynamic tool schemas on thread/start. The author will need
      // these on a later turn of the same thread; the plan itself has no tool grants.
      const initialTools =
        input.job.kind === 'plan'
          ? dynamicTools.filter((t) => t.name === 'read_review' || t.name === 'record_decision')
          : undefined;
      return await this.execute(
        { ...session, onSession },
        executable,
        deadline,
        false,
        initialTools,
      );
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        error.code !== 'context_window_exceeded' ||
        input.job.role !== 'reviewer' ||
        !['review', 'verify_merge'].includes(input.job.kind) ||
        !threadId ||
        input.signal.aborted
      )
        throw error;
      input.onEvent('review.compacting', {});
      return this.execute(
        {
          ...session,
          threadId,
          onSession,
          instructions:
            session.instructions +
            '\nContinue the interrupted review. Inspect the saved draft or report and the current pinned revision before acting. Preserve completed work and do not duplicate findings.',
        },
        executable,
        deadline,
        true,
      );
    }
  }
  runSession(input: SessionInput): Promise<AgentResult> {
    const deadline = Date.now() + (this.options.timeoutMs ?? 20 * 60 * 1000);
    return this.execute(input, codexExecutable(this.options.executable), deadline);
  }
  private async execute(
    input: SessionInput,
    executable: string,
    deadline: number,
    compacting = false,
    initialTools?: SessionInput['tools'],
  ): Promise<AgentResult> {
    const rpc = new CodexConnection(executable, this.options.args);
    const profile = input.profile,
      readOnly = input.readOnly;
    const host = input.execution !== 'sandbox';
    let threadId = input.threadId;
    let turnId: string | undefined;
    const recoveringContext = compacting;
    const usageStore = this.options.usageStore;
    const checkpoint =
      threadId && !compacting
        ? usageStore?.setting<UsageCheckpoint | null>(checkpointKey(threadId))
        : undefined;
    let confirmedBoundary: UsageBoundary | undefined;
    let baselineTurnId: string | undefined;
    let resumePage: ResumeTurnPage | null | undefined;
    let unmeasuredOrigin = false;
    let startingTurn = false;
    const precedingUsage = new Map<string, UsageSnapshot[]>();
    const earlyUsage: { turnId: string; snapshot: UsageSnapshot }[] = [];
    const workUsage: UsageSnapshot[] = [];
    const boundarySamples: { snapshot: UsageSnapshot; crossedReset: boolean }[] = [];
    let boundaryLimit: UsageSnapshot['total'] | undefined;
    let candidates: UsageSnapshot[] = [];
    let usage: ReturnType<typeof trackUsage> | undefined;
    const startsAtZero = () =>
      !input.threadId || (unmeasuredOrigin && !confirmedBoundary && !candidates.length);
    const precedingSamples = () =>
      confirmedBoundary ? [confirmedBoundary.latest, ...candidates] : candidates;
    const foldBoundary = (samples: UsageSnapshot[], limit?: UsageSnapshot['total']) => {
      const baseline = samples.reduce(
        advanceUsageBaseline,
        confirmedBoundary && restoreUsageBoundary(confirmedBoundary),
      );
      return baseline && selectUsageBoundary(baseline, confirmedBoundary, samples, limit);
    };
    const startUsage = (id: string, activeThread: string) => {
      // The preceding turn may already have reported this reset. Its totals
      // still need a limit from a work sample.
      const selected = foldBoundary(candidates);
      const preceding = selected?.baseline;
      const reset = preceding?.reset;
      const savedReset = confirmedBoundary?.reset;
      const useSaved =
        confirmedBoundary && (!reset || (savedReset && sameCounts(reset, savedReset)));
      return trackUsage(
        activeThread,
        id,
        preceding && serializeUsageBoundary(preceding),
        startsAtZero(),
        !!useSaved && !selected?.uncertain,
      );
    };
    const reconcileUsage = (id: string, activeThread: string, limit?: UsageSnapshot['total']) => {
      if (limit) {
        let selected = foldBoundary(candidates, limit);
        if (selected && countsRegressed(limit, selected.baseline.latest.total))
          selected = foldBoundary(
            candidates.filter((candidate) => !countsRegressed(limit, candidate.total)),
            limit,
          );
        const baseline = selected?.baseline;
        const uncertainStart =
          baseline &&
          (countsRegressed(limit, baseline.latest.total) ||
            selected?.uncertain ||
            (confirmedBoundary &&
              !countsRegressed(limit, confirmedBoundary.latest.total) &&
              countsRegressed(baseline.latest.total, confirmedBoundary.latest.total)));
        usage = trackUsage(
          activeThread,
          id,
          baseline && serializeUsageBoundary(baseline),
          startsAtZero(),
          !uncertainStart,
        );
      } else {
        usage = startUsage(id, activeThread);
      }
      let updated;
      for (const sample of workUsage) updated = usage.observe(sample) ?? updated;
      return updated ?? { threadId: activeThread, turnId: id, coverage: 'unknown' as const };
    };
    const sampleLimit = (
      snapshot: UsageSnapshot,
      crossedReset: boolean,
      preceding: UsageSnapshot[],
    ) => {
      if (
        boundarySaw(confirmedBoundary, snapshot.total) ||
        preceding.some((prior) => sameCounts(prior.total, snapshot.total))
      ) {
        if (crossedReset) return;
        const selected = foldBoundary(candidates);
        if (selected?.before?.has(countsKey(snapshot.total))) return;
        const latest = selected?.baseline.latest.total;
        if (
          latest &&
          !sameCounts(latest, snapshot.total) &&
          !countsRegressed(latest, snapshot.total)
        )
          return;
      }
      const limit = workBoundaryLimit(snapshot, preceding);
      if (
        crossedReset &&
        confirmedBoundary &&
        (countsRegressed(limit, confirmedBoundary.latest.total) ||
          !countsRegressed(confirmedBoundary.latest.total, snapshot.total))
      )
        return;
      return limit;
    };
    const observeUsage = (id: string, snapshot: UsageSnapshot): RunTurnUsage | undefined => {
      if (!usage || !turnId || !threadId) return;
      if (id === turnId) {
        workUsage.push(snapshot);
        const crossedReset = usage.crossedReset();
        const updated = usage.observe(snapshot);
        if (snapshot.contextFull || (crossedReset && !usage.isBeforeReset(snapshot)))
          return updated;
        boundarySamples.push({ snapshot, crossedReset });
        const measuredLimit = sampleLimit(snapshot, crossedReset, precedingSamples());
        if (!measuredLimit) return updated;
        const limit = tightenUsageLimit(boundaryLimit, measuredLimit);
        if (!boundaryLimit || countsRegressed(limit, boundaryLimit)) {
          boundaryLimit = limit;
          return reconcileUsage(turnId, threadId, limit);
        }
        return updated;
      }
      if (id !== baselineTurnId) return;
      candidates.push(snapshot);
      if (!workUsage.length) {
        usage = startUsage(turnId, threadId);
        return;
      }
      let updated;
      // A late predecessor reset can make the apparent work reset a replay.
      // Reclassify the work observations before choosing a limit in that case.
      if (usage.crossedReset() && snapshot.contextFull) {
        updated = reconcileUsage(turnId, threadId);
        if (!usage.crossedReset()) {
          boundarySamples.length = 0;
          for (const work of workUsage) {
            if (!work.contextFull) boundarySamples.push({ snapshot: work, crossedReset: false });
          }
        }
      }
      const preceding = precedingSamples();
      boundaryLimit = boundarySamples.reduce<UsageSnapshot['total'] | undefined>((limit, entry) => {
        const measured = sampleLimit(entry.snapshot, entry.crossedReset, preceding);
        return measured ? tightenUsageLimit(limit, measured) : limit;
      }, undefined);
      if (boundaryLimit || snapshot.contextFull || boundarySamples.length)
        return reconcileUsage(turnId, threadId, boundaryLimit);
      return updated;
    };
    let final = '',
      completed = false;
    let turnEnded = false;
    let toolChain = Promise.resolve();
    const earlyCompletions = new Map<string, Record<string, unknown>>();
    let resolveDone!: () => void, rejectDone!: (e: Error) => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    // The connection can close while initialize/start is awaited. Attach a handler
    // immediately so a rejected completion promise cannot become unhandled.
    void done.catch(() => {});
    const abort = () => {
      rejectDone(new AppError('run_cancelled', 'Agent run interrupted'));
      rpc.close();
    };
    input.signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(
      () => {
        rejectDone(new AppError('run_timeout', 'Agent exceeded the configured run time limit'));
        rpc.close();
      },
      Math.max(1, deadline - Date.now()),
    );
    const acceptCompletion = (turn: Record<string, unknown>) => {
      if (turnEnded) return;
      turnEnded = true;
      const finalUsage = usage?.finish(turn.status === 'completed');
      if (finalUsage) input.onTurnUsage?.(finalUsage);
      if (turn.status !== 'completed') {
        if (
          (turn.error as { codexErrorInfo?: unknown } | null)?.codexErrorInfo ===
          'contextWindowExceeded'
        ) {
          rejectDone(
            new AppError(
              'context_window_exceeded',
              'Codex reached the context limit for this thread.',
            ),
          );
          return;
        }
        if (
          (turn.error as { codexErrorInfo?: unknown } | null)?.codexErrorInfo ===
          'usageLimitExceeded'
        ) {
          rejectDone(new AppError(quotaExhausted, quotaWaitReason));
          return;
        }
        rejectDone(
          new AppError(
            'incomplete_turn',
            `Codex turn ${String(turn.status)}: ${redact(turn.error ?? '')}`,
          ),
        );
        return;
      }
      const boundary = usage?.boundary();
      if (boundary && threadId && turnId && !input.signal.aborted)
        usageStore?.setSetting(checkpointKey(threadId), {
          turnId,
          baseline: boundary,
        } satisfies UsageCheckpoint);
      completed = true;
      resolveDone();
    };
    rpc.on('diagnostic', (text) => input.onEvent('runtime.diagnostic', text));
    rpc.on('closed', (error) => {
      if (!completed) rejectDone(error);
    });
    rpc.on('message', (message: RpcMessage) => {
      const params = message.params ?? {};
      if (params.threadId && threadId && params.threadId !== threadId) return;
      if (message.method === 'thread/tokenUsage/updated') {
        if (
          !input.onTurnUsage ||
          input.signal.aborted ||
          message.id !== undefined ||
          !threadId ||
          params.threadId !== threadId ||
          typeof params.turnId !== 'string' ||
          !params.turnId
        )
          return;
        const snapshot = parseUsage(params.tokenUsage);
        if (!snapshot) return;
        if (compacting || (!startingTurn && input.threadId)) {
          const samples = precedingUsage.get(params.turnId) ?? [];
          samples.push(snapshot);
          precedingUsage.set(params.turnId, samples);
        } else if (turnId && !turnEnded) {
          try {
            const observation = observeUsage(params.turnId, snapshot);
            if (observation) input.onTurnUsage(observation);
          } catch (error) {
            rejectDone(error instanceof Error ? error : new Error(String(error)));
          }
        } else if (startingTurn && !turnId && !earlyCompletions.has(params.turnId)) {
          earlyUsage.push({ turnId: params.turnId, snapshot });
        }
        return;
      }
      if (compacting) {
        if (message.id !== undefined && message.method)
          rpc.send({
            id: message.id,
            error: { code: -32601, message: 'Tools are unavailable during compaction' },
          });
        return;
      }
      if (message.id !== undefined && message.method) {
        toolChain = toolChain
          .then(async () => {
            if (message.method === 'item/tool/call') {
              try {
                input.onEvent('tool.started', {
                  tool: params.tool,
                  arguments: params.arguments,
                });
                if (input.signal.aborted)
                  throw new AppError('run_cancelled', 'Run is no longer active');
                if (!tools.some((t) => t.name === params.tool))
                  throw new AppError(
                    'role_forbidden',
                    'This tool is unavailable in the current turn',
                    403,
                  );
                const result = await input.onTool(
                  String(params.tool),
                  params.arguments,
                  String(params.callId),
                );
                rpc.respond(message.id!, {
                  success: true,
                  contentItems: [{ type: 'inputText', text: JSON.stringify(result) }],
                });
                input.onEvent('tool.completed', { tool: params.tool, result });
              } catch (error) {
                rpc.respond(message.id!, {
                  success: false,
                  contentItems: [{ type: 'inputText', text: redact(String(error)) }],
                });
                input.onEvent('tool.failed', {
                  tool: params.tool,
                  error: redact(String(error)),
                });
              }
            } else {
              // A host permission request is not interpreted as a grant. Surface it and
              // return a protocol-valid refusal; the agent can explain the missing step.
              input.onEvent('runtime.permission_requested', {
                method: message.method,
                params,
              });
              if (message.method === 'item/permissions/requestApproval')
                rpc.respond(message.id!, { permissions: {}, scope: 'turn' });
              else if (message.method?.includes('requestApproval'))
                rpc.respond(message.id!, { decision: 'decline' });
              else if (message.method?.includes('requestUserInput'))
                rpc.respond(message.id!, { answers: {} });
              else if (message.method?.includes('elicitation'))
                rpc.respond(message.id!, { action: 'decline', content: null });
              else
                rpc.send({
                  id: message.id,
                  error: { code: -32601, message: 'Unsupported host request' },
                });
            }
          })
          .catch((error) => rejectDone(error instanceof Error ? error : new Error(String(error))));
        return;
      }
      if (params.turnId && turnId && params.turnId !== turnId) return;
      if (message.method === 'item/completed') {
        const item = params.item as Record<string, unknown> | undefined;
        if (item?.type === 'agentMessage' && item.phase !== 'commentary')
          final = String(item.text ?? '');
        if (
          item?.type === 'agentMessage' &&
          item.phase === 'commentary' &&
          typeof item.text === 'string'
        )
          input.onAssistantMessage?.({ id: String(item.id ?? ''), text: item.text });
        if (item && !['reasoning', 'userMessage'].includes(String(item.type)))
          input.onEvent('runtime.item', item);
      } else if (message.method === 'item/agentMessage/delta') {
        input.onEvent('runtime.text', {
          delta: params.delta,
          itemId: params.itemId,
        });
      } else if (message.method === 'turn/completed' && params.threadId === threadId) {
        const turn = params.turn as Record<string, unknown>;
        if (turnId === turn.id) {
          try {
            acceptCompletion(turn);
          } catch (error) {
            rejectDone(error instanceof Error ? error : new Error(String(error)));
          }
        } else if (!turnId) earlyCompletions.set(String(turn.id), turn);
      } else if (message.method === 'error') input.onEvent('runtime.error', params);
    });
    let history: Awaited<ReturnType<typeof startReviewHistory>> | undefined;
    const tools = input.tools ?? dynamicTools;
    const isHistoryTool = (tool: { name: string }) =>
      tool.name === coverageTool.name ||
      tool.name === reviewDecisionTool.name ||
      tool.name === publishedReviewTool.name ||
      tool.name === sourceReviewTool.name;
    try {
      if (input.signal.aborted) throw new AppError('run_cancelled', 'Run is already cancelled');
      const env = runEnvironment(input.processScope, deadline);
      await rpc.start(input.cwd, host, env);
      // Dynamic schemas are persisted in Codex rollouts. Configure the read-only
      // MCP tool on both start and resume so older threads can discover it.
      if (tools.some(isHistoryTool)) history = await startReviewHistory(input);
      const compactAt = Number(process.env.DADDYLOOP_CODEX_COMPACT_AT);
      const config = {
        ...(Number.isSafeInteger(compactAt) &&
          compactAt > 0 && { model_auto_compact_token_limit: compactAt }),
        'features.apps': false,
        'features.multi_agent': false,
        mcp_servers: history?.config ?? {},
        'shell_environment_policy.inherit': host ? 'all' : 'core',
        ...(env && { 'shell_environment_policy.set': env }),
      };
      const common = {
        cwd: input.cwd,
        runtimeWorkspaceRoots: [input.cwd],
        approvalPolicy: 'never',
        sandbox: host ? 'danger-full-access' : readOnly ? 'read-only' : 'workspace-write',
        config,
        ...(profile?.model || this.options.model
          ? { model: profile?.model ?? this.options.model }
          : {}),
        developerInstructions: executionInstructions(input),
      };
      if (threadId) {
        const resumed = await rpc.request<ResumedThread>('thread/resume', {
          ...common,
          threadId,
          excludeTurns: true,
          ...(input.onTurnUsage &&
            !compacting && {
              initialTurnsPage: { limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' },
            }),
        });
        resumePage = resumed.initialTurnsPage;
        const previous = resumePage?.data?.[0];
        const nextCursor = resumePage?.nextCursor;
        if (
          input.onTurnUsage &&
          !compacting &&
          previous &&
          ['interrupted', 'failed', 'completed'].includes(previous.status) &&
          (nextCursor === null || (typeof nextCursor === 'string' && nextCursor.length > 0)) &&
          !checkpoint &&
          resumed.thread?.id === threadId &&
          !resumed.thread.forkedFromId
        ) {
          unmeasuredOrigin = await hasUnmeasuredOrigin(
            resumed.thread.path,
            threadId,
            previous.id,
            nextCursor !== null,
          );
        }
        if (compacting) {
          if (usageStore?.setting(checkpointKey(threadId)))
            usageStore.setSetting(checkpointKey(threadId), null);
          precedingUsage.clear();
          const compactTurn = await compactThread(rpc, threadId, done);
          // A compaction sample belongs to the maintenance turn. It can only
          // serve as the starting total for the next review turn.
          baselineTurnId = compactTurn;
          compacting = false;
          input.onEvent('review.compacted', {});
        }
        // A resumed rollout can retain developer messages from its first launch.
        // Append the current policy at developer priority before the model runs.
        await rpc.request('thread/inject_items', {
          threadId,
          items: [
            {
              type: 'message',
              role: 'developer',
              content: [{ type: 'input_text', text: common.developerInstructions }],
            },
          ],
        });
      } else {
        const response = await rpc.request<{ thread: { id: string } }>('thread/start', {
          ...common,
          serviceName: 'daddyloop',
          ...(input.owner?.kind === 'maintenance' && { ephemeral: true }),
          dynamicTools: (initialTools ?? tools).filter((tool) => !isHistoryTool(tool)),
        });
        threadId = response.thread.id;
      }
      input.onSession(threadId!);
      if (input.threadId && !recoveringContext) {
        // The last turn in the resumed history owns the boundary. An old
        // checkpoint can survive an intervening turn from an older adapter.
        const previous = resumePage?.data?.[0];
        if (previous && previous.status !== 'inProgress') baselineTurnId = previous.id;
        else if (!resumePage && precedingUsage.size === 1)
          baselineTurnId = precedingUsage.keys().next().value;
      }
      if (checkpoint && baselineTurnId === checkpoint.turnId)
        confirmedBoundary = checkpoint.baseline;
      if (baselineTurnId) candidates = precedingUsage.get(baselineTurnId) ?? [];
      startingTurn = true;
      // A turn may mutate the stream even if its start response is lost. Reuse
      // the preceding boundary only in this execution until a new one is confirmed.
      if (threadId && usageStore?.setting(checkpointKey(threadId)))
        usageStore.setSetting(checkpointKey(threadId), null);
      const response = await rpc.request<{ turn: { id: string } }>('turn/start', {
        threadId,
        ...(profile?.model ? { model: profile.model } : {}),
        ...(profile?.effort ? { effort: profile.effort } : {}),
        runtimeWorkspaceRoots: [input.cwd],
        input: [{ type: 'text', text: input.prompt }],
        outputSchema: z.toJSONSchema(resultSchema, { target: 'draft-7' }),
        sandboxPolicy: host
          ? { type: 'dangerFullAccess' }
          : readOnly
            ? { type: 'readOnly', networkAccess: false }
            : {
                type: 'workspaceWrite',
                writableRoots: [
                  input.cwd,
                  ...(input.processScope ? [input.processScope.cacheDir] : []),
                ],
                networkAccess: false,
                excludeTmpdirEnvVar: true,
                excludeSlashTmp: true,
              },
      });
      turnId = response.turn.id;
      const earlyCompletion = earlyCompletions.get(turnId);
      if (input.onTurnUsage && !input.signal.aborted) {
        usage = startUsage(turnId, threadId!);
        let initialUsage;
        for (const observation of earlyUsage)
          initialUsage = observeUsage(observation.turnId, observation.snapshot) ?? initialUsage;
        if (earlyCompletion)
          initialUsage = usage.finish(earlyCompletion.status === 'completed') ?? initialUsage;
        input.onSession(
          threadId!,
          turnId,
          initialUsage ?? {
            threadId: threadId!,
            turnId,
            coverage: 'unknown',
          },
        );
      } else input.onSession(threadId!, turnId);
      earlyUsage.length = 0;
      if (earlyCompletion) acceptCompletion(earlyCompletion);
      await done.finally(() => toolChain);
      let parsed: z.infer<typeof resultSchema>;
      try {
        parsed = resultSchema.parse(JSON.parse(final));
      } catch {
        throw new AppError(
          'invalid_agent_result',
          'Codex did not return a complete, valid review result. See run events; the workflow was not advanced.',
        );
      }
      input.onEvent('runtime.result', parsed);
      return { ...parsed, question: parsed.question ?? undefined };
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener('abort', abort);
      rpc.close();
      await history?.close();
    }
  }
}
