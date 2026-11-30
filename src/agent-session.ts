// Agent session - core agentic loop implementation

import type { LanguageModelUsage, ModelMessage, SystemModelMessage, Tool } from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { randomUUID } from "crypto";
import {
  ModelConfig,
  AgentSessionConfig,
  AgentSessionResult,
  AgentSession,
  SessionState,
  Message,
  defaultLogger,
  DEFAULT_SYSTEM_PROMPT,
  Logger,
  ToolCallInfo,
  ToolResultInfo,
  ErrorInfo,
  SessionCompleteInfo,
  LanguageModelSettings,
  UsageTotals,
} from "./types.js";
import { SessionStoppedError } from "./errors.js";
import {
  LLMCallError,
  generateWithRetry,
  sanitizeSettings,
  withRequestTimeout,
  type RetryOptions,
} from "./llm.js";
import {
  CONTINUE_MESSAGE,
  SUMMARY_PREFIX,
  chunkMessages,
  estimateMessageTokens,
  estimateStaticTokens,
  splitForCompaction,
  summaryPrompt,
} from "./compaction.js";
import { buildTools } from "./tools.js";

const DEFAULT_MAX_TURNS = 50;
const DEFAULT_KEEP_RECENT_TURNS = 2;
const DEFAULT_LLM_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
const DEFAULT_RETRY_MAX_DELAY_MS = 30000;
const MAX_IDLE_TURNS = 2; // send the task_complete reminder after this many idle turns

function createReminderMessage(): string {
  return `REMINDER: If you have completed your task, you must call the task_complete tool with a summary of what you accomplished. If you are not done yet, please continue working or explain what you need.`;
}

function emptyUsage(): UsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    reasoningTokens: 0,
    llmCalls: 0,
    turns: 0,
    summarizations: 0,
  };
}

function withCacheControl<T extends { providerOptions?: any }>(message: T): T {
  const existing = message.providerOptions ?? {};
  return {
    ...message,
    providerOptions: {
      ...existing,
      anthropic: { ...(existing.anthropic ?? {}), cacheControl: { type: "ephemeral" } },
    },
  };
}

/** Everything a running session needs, resolved once at start. */
interface SessionRuntime {
  sessionId: string;
  config: AgentSessionConfig;
  logger: Logger;
  signal: AbortSignal;
  model: LanguageModelV4;
  settings: LanguageModelSettings;
  summaryModel: LanguageModelV4;
  summarySettings: LanguageModelSettings;
  systemPrompt: string;
  tools: Record<string, Tool>;
  retry: RetryOptions;
  keepRecentTurns: number;
  staticTokens?: number;
  inbox: Message[];
}

async function notifyMessages(rt: SessionRuntime, state: SessionState) {
  await rt.config.callbacks?.onMessagesUpdate?.(rt.sessionId, state.messages);
}

async function reportError(rt: SessionRuntime, info: ErrorInfo) {
  await rt.config.callbacks?.onError?.(rt.sessionId, info);
}

async function recordUsage(
  rt: SessionRuntime,
  state: SessionState,
  usage: LanguageModelUsage | undefined,
  source: "turn" | "summarization",
) {
  const t = state.usage;
  t.llmCalls++;
  if (source === "turn") t.turns++;
  if (usage) {
    t.inputTokens += usage.inputTokens ?? 0;
    t.outputTokens += usage.outputTokens ?? 0;
    t.totalTokens += usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    t.cachedInputTokens += usage.inputTokenDetails?.cacheReadTokens ?? 0;
    t.cacheWriteInputTokens += usage.inputTokenDetails?.cacheWriteTokens ?? 0;
    t.reasoningTokens += usage.outputTokenDetails?.reasoningTokens ?? 0;
  }
  if (rt.config.callbacks?.onUsage && usage) {
    await rt.config.callbacks.onUsage(rt.sessionId, {
      source,
      turn: state.turnCount,
      usage,
      totals: { ...t },
    });
  }
}

/** Build the instructions + messages actually sent to the model (prompt caching applied). */
function buildRequest(rt: SessionRuntime, messages: Message[]) {
  if (!rt.config.promptCaching || messages.length === 0) {
    return {
      instructions: rt.systemPrompt as string | SystemModelMessage,
      messages: messages as ModelMessage[],
    };
  }
  const instructions = withCacheControl<SystemModelMessage>({
    role: "system",
    content: rt.systemPrompt,
  });
  const copy = [...messages] as ModelMessage[];
  copy[copy.length - 1] = withCacheControl(copy[copy.length - 1]);
  return { instructions, messages: copy };
}

/** Current prompt size: provider-reported when available, otherwise estimated. */
async function currentPromptTokens(rt: SessionRuntime, state: SessionState): Promise<number> {
  if (state.lastInputTokens != null && state.lastInputMessageCount != null) {
    return (
      state.lastInputTokens +
      estimateMessageTokens(state.messages.slice(state.lastInputMessageCount))
    );
  }
  if (rt.staticTokens == null) {
    rt.staticTokens = await estimateStaticTokens(rt.systemPrompt, rt.tools);
  }
  return rt.staticTokens + estimateMessageTokens(state.messages);
}

/** Anthropic treats a trailing assistant message as prefill; never send one. */
function ensureEndsWithUserTurn(state: SessionState, text = CONTINUE_MESSAGE): boolean {
  const last = state.messages[state.messages.length - 1];
  if (last && last.role === "assistant") {
    state.messages.push({ role: "user", content: text });
    return true;
  }
  return false;
}

/**
 * Summarize the older part of the history, keeping the last N turns verbatim.
 * Returns true if the history was compacted. Throws SessionStoppedError on stop;
 * other failures are reported and return false.
 */
async function compactHistory(
  rt: SessionRuntime,
  state: SessionState,
  reason: string,
): Promise<boolean> {
  const { config, sessionId, logger } = rt;
  const split = splitForCompaction(state.messages, rt.keepRecentTurns);
  if (!split) {
    logger.info(`Compaction skipped (${reason}): nothing old enough to summarize`);
    return false;
  }
  logger.info(
    `Compacting history (${reason}): summarizing ${split.older.length} messages, keeping ${split.recent.length}`,
  );
  try {
    let toSummarize = split.older;
    if (config.callbacks?.onBeforeSummarize) {
      toSummarize = await config.callbacks.onBeforeSummarize(sessionId, split.older);
      logger.trace(`onBeforeSummarize: ${split.older.length} → ${toSummarize.length} messages`);
    }

    const chunkTokens =
      config.summaryChunkTokens ?? Math.max(1000, Math.floor((config.tokenLimit ?? 8000) / 2));
    const chunks = chunkMessages(toSummarize, chunkTokens);
    let summary: string | undefined;
    for (let i = 0; i < chunks.length; i++) {
      const result = await generateWithRetry({
        model: rt.summaryModel,
        settings: rt.summarySettings,
        prompt: summaryPrompt(chunks[i], summary, i, chunks.length),
        signal: rt.signal,
        retry: rt.retry,
        phase: "summarization",
        turn: state.turnCount,
        logger,
        onError: (info) => reportError(rt, info),
      });
      await recordUsage(rt, state, result.totalUsage ?? result.usage, "summarization");
      summary = result.text;
    }

    let next: Message[] = [
      { role: "user", content: `${SUMMARY_PREFIX}\n\n${summary ?? "(empty)"}` },
      ...split.recent,
    ];
    if (config.callbacks?.onAfterSummarize) {
      const count = next.length;
      next = await config.callbacks.onAfterSummarize(sessionId, next);
      logger.trace(`onAfterSummarize: ${count} → ${next.length} messages`);
    }
    const before = state.messages.length;
    state.messages = next;
    ensureEndsWithUserTurn(state);
    state.usage.summarizations++;
    state.lastInputTokens = undefined;
    state.lastInputMessageCount = undefined;
    logger.info(`Messages compacted: ${before} → ${state.messages.length}`);
    await notifyMessages(rt, state);
    return true;
  } catch (error: any) {
    if (error instanceof SessionStoppedError) throw error;
    logger.error(`Summarization failed: ${error.message}`);
    if (!(error instanceof LLMCallError)) {
      // LLM failures were already reported per attempt by generateWithRetry
      await reportError(rt, { error, turn: state.turnCount, phase: "summarization" });
    }
    return false;
  }
}

/** Drain injected messages (mailbox) into the history. */
function drainInbox(rt: SessionRuntime, state: SessionState): number {
  const n = rt.inbox.length;
  if (n > 0) {
    state.messages.push(...rt.inbox.splice(0, n));
    rt.logger.trace(`Delivered ${n} injected message(s)`);
  }
  return n;
}

function endWithError(state: SessionState, error: unknown) {
  state.shouldContinue = false;
  state.completionReason = "error";
  state.error = error instanceof Error ? error : new Error(String(error));
}

/**
 * Run a single turn of the agentic loop
 */
async function runTurn(rt: SessionRuntime, state: SessionState, idle: { turns: number }) {
  const { config, sessionId, logger } = rt;
  const callbacks = config.callbacks;

  state.turnCount++;
  state.turnsThisRun++;
  logger.trace(`Starting turn ${state.turnCount}`);
  await callbacks?.onTurnStart?.(sessionId, state.turnCount);

  // Deliver injected messages; never send a history ending on an assistant message
  let changed = drainInbox(rt, state) > 0;
  if (changed) {
    idle.turns = 0;
  } else if (state.messages[state.messages.length - 1]?.role === "assistant") {
    idle.turns++;
    const nudge = idle.turns >= MAX_IDLE_TURNS;
    if (nudge) {
      logger.info(`Agent idle for ${idle.turns} turns, sending reminder`);
      idle.turns = 0;
    }
    changed = ensureEndsWithUserTurn(state, nudge ? createReminderMessage() : CONTINUE_MESSAGE);
  } else {
    idle.turns = 0;
  }
  if (changed) await notifyMessages(rt, state);

  // Compact before calling if the prompt is over the limit
  if (config.tokenLimit) {
    const tokens = await currentPromptTokens(rt, state);
    if (tokens > config.tokenLimit) {
      logger.info(`Token limit exceeded (${tokens}/${config.tokenLimit}), triggering summarization`);
      await compactHistory(rt, state, "token limit");
    }
  }

  // Call the model (compacting and retrying once on context overflow)
  let result: Awaited<ReturnType<typeof generateWithRetry>>;
  let overflowRetried = false;
  for (;;) {
    const request = buildRequest(rt, state.messages);
    const sentCount = state.messages.length;
    try {
      result = await generateWithRetry({
        model: rt.model,
        settings: rt.settings,
        instructions: request.instructions,
        messages: request.messages,
        tools: rt.tools,
        signal: rt.signal,
        retry: rt.retry,
        phase: "llm",
        turn: state.turnCount,
        logger,
        onError: (info) => reportError(rt, info),
      });
      state.lastInputMessageCount = sentCount;
      break;
    } catch (error: any) {
      if (error instanceof SessionStoppedError) return;
      if (
        error instanceof LLMCallError &&
        error.classification.kind === "context_overflow" &&
        !overflowRetried
      ) {
        overflowRetried = true;
        if (await compactHistory(rt, state, "context overflow")) continue;
      }
      endWithError(state, error instanceof LLMCallError ? error.original : error);
      return;
    }
  }

  state.lastInputTokens = result.usage?.inputTokens;
  await recordUsage(rt, state, result.totalUsage ?? result.usage, "turn");

  if (result.text) {
    logger.trace(`Assistant response: ${result.text.substring(0, 200)}...`);
    state.finalOutput = result.text;
    await callbacks?.onAssistantMessage?.(sessionId, result.text, state.turnCount);
  }

  const responseMessages = result.response.messages as Message[];
  const invalidCallIds = new Set<string>();

  // Tool calls (already executed by the SDK at this point)
  for (const toolCall of result.toolCalls ?? []) {
    const tc = toolCall as any;
    if (tc.invalid === true) {
      invalidCallIds.add(tc.toolCallId);
      const error = new Error(tc.error?.message || "Invalid tool call format");
      logger.error(`Invalid tool call for ${tc.toolName}: ${error.message}`);
      await reportError(rt, { error, turn: state.turnCount, phase: "tool_call" });
      continue;
    }
    const info: ToolCallInfo = { toolName: tc.toolName, args: tc.input, turn: state.turnCount };
    logger.trace(`Tool call: ${tc.toolName}`, tc.input);
    await callbacks?.onToolCall?.(sessionId, info);
  }

  // Tool execution errors (the SDK already returned them to the model as tool errors)
  for (const part of (result.content ?? []) as any[]) {
    if (part.type === "tool-error" && !invalidCallIds.has(part.toolCallId)) {
      const error = part.error instanceof Error ? part.error : new Error(String(part.error));
      logger.error(`Tool ${part.toolName} failed: ${error.message}`);
      await reportError(rt, { error, turn: state.turnCount, phase: "tool_execution" });
    }
  }

  // Tool results
  for (const toolResult of result.toolResults ?? []) {
    const tr = toolResult as any;
    const resultData = tr.output;

    if (resultData && typeof resultData === "object" && resultData.__task_complete__) {
      logger.info(`Task completed: ${resultData.summary}`);
      state.shouldContinue = false;
      state.completionReason = "task_complete";
      state.taskResult = resultData.result;
      state.finalOutput = resultData.summary;
      state.messages.push(...responseMessages);
      state.messages.push({ role: "user", content: `Task marked as complete. Session ending.` });
      await notifyMessages(rt, state);
      return;
    }

    if (resultData && typeof resultData === "object" && resultData.__suspend__) {
      logger.info(`Session suspended: ${resultData.reason}`);
      state.shouldContinue = false;
      state.completionReason = "suspended";
      state.suspendInfo = {
        reason: resultData.reason,
        data: resultData.data,
        turn: state.turnCount,
      };
      state.messages.push(...responseMessages);
      await notifyMessages(rt, state);
      await callbacks?.onSuspend?.(sessionId, state.suspendInfo);
      return;
    }

    const info: ToolResultInfo = {
      toolName: tr.toolName,
      result: resultData,
      turn: state.turnCount,
    };
    logger.trace(`Tool result: ${tr.toolName}`, resultData);
    await callbacks?.onToolResult?.(sessionId, info);
  }

  // Assistant message (text and/or tool calls) + tool result messages
  state.messages.push(...responseMessages);
  await notifyMessages(rt, state);
}

/**
 * Run an agent session with the agentic loop
 * Returns immediately with session object containing sessionId and promise
 */
export function runAgentSession(
  modelConfig: ModelConfig,
  sessionConfig: AgentSessionConfig,
): AgentSession {
  const logger = sessionConfig.logger || defaultLogger;
  const maxTurns = sessionConfig.maxTurns || DEFAULT_MAX_TURNS;
  const sessionId = sessionConfig.sessionId || randomUUID();

  // Session-owned cancellation, optionally linked to a caller-supplied signal
  const controller = new AbortController();
  const external = sessionConfig.abortSignal;
  const onExternalAbort = () =>
    controller.abort(new SessionStoppedError("Session aborted by caller"));
  if (external) {
    if (external.aborted) onExternalAbort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }

  const initialMessages = sessionConfig.messages || [];
  let derivedInitialMessage: string;
  if (initialMessages.length > 0) {
    derivedInitialMessage = `Resumed from ${initialMessages.length} previous messages`;
    logger.info(`Resuming session ${sessionId} from ${initialMessages.length} messages`);
  } else {
    derivedInitialMessage =
      sessionConfig.initialMessage || "Begin working on your assigned task.";
    logger.info(`Starting new session: ${sessionId}`);
  }
  logger.info(`  Max turns: ${maxTurns}`);

  const priorTurns =
    sessionConfig.turnCount ?? initialMessages.filter((m) => m.role === "assistant").length;

  const state: SessionState = {
    messages: initialMessages.length > 0 ? [...initialMessages] : [],
    turnCount: priorTurns,
    turnsThisRun: 0,
    finalOutput: "",
    shouldContinue: true,
    completionReason: "max_turns",
    usage: emptyUsage(),
  };

  if (initialMessages.length === 0) {
    state.messages.push({ role: "user", content: derivedInitialMessage });
  } else {
    ensureEndsWithUserTurn(state);
  }

  const settings = sanitizeSettings(
    modelConfig.languageModelSettings,
    logger,
    "languageModelSettings",
  );
  const summaryBase = modelConfig.summaryLanguageModel ?? modelConfig.languageModel;
  const summarySettings = modelConfig.summaryLanguageModel
    ? sanitizeSettings(
        modelConfig.summaryLanguageModelSettings,
        logger,
        "summaryLanguageModelSettings",
      )
    : settings;

  const rt: SessionRuntime = {
    sessionId,
    config: sessionConfig,
    logger,
    signal: controller.signal,
    model: withRequestTimeout(modelConfig.languageModel, sessionConfig.llmTimeout),
    settings,
    summaryModel: withRequestTimeout(summaryBase, sessionConfig.llmTimeout),
    summarySettings,
    systemPrompt: sessionConfig.systemPrompt || DEFAULT_SYSTEM_PROMPT,
    tools: buildTools(sessionConfig.tools || {}, sessionConfig.toolTimeout),
    retry: {
      maxRetries: sessionConfig.llmMaxRetries ?? DEFAULT_LLM_MAX_RETRIES,
      baseDelayMs: sessionConfig.llmRetryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
      maxDelayMs: sessionConfig.llmRetryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
    },
    keepRecentTurns: sessionConfig.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS,
    inbox: [],
  };

  let done = false;
  // True once the session has started building its result; inject() is refused from then on.
  let closed = false;

  const buildResult = (): AgentSessionResult => ({
    sessionId,
    finalOutput: state.finalOutput,
    totalTurns: state.turnCount,
    turnsThisRun: state.turnsThisRun,
    completionReason: state.completionReason,
    messages: state.messages,
    taskResult: state.taskResult,
    suspendInfo: state.suspendInfo,
    usage: { ...state.usage },
    undeliveredMessages: rt.inbox.splice(0),
    ...(state.error ? { error: state.error } : {}),
  });

  const promise = (async (): Promise<AgentSessionResult> => {
    const idle = { turns: 0 };
    const turnBudgetLeft = () =>
      state.turnsThisRun < maxTurns &&
      (sessionConfig.maxTotalTurns == null || state.turnCount < sessionConfig.maxTotalTurns);

    try {
      await notifyMessages(rt, state);

      while (state.shouldContinue && !rt.signal.aborted && turnBudgetLeft()) {
        await runTurn(rt, state, idle);
      }

      if (state.shouldContinue) {
        if (rt.signal.aborted) {
          state.completionReason = "stopped";
          logger.info("Session stopped by request");
        } else {
          state.completionReason = "max_turns";
          logger.info(
            `Max turns reached (${state.turnsThisRun} this run, ${state.turnCount} total) - ending session`,
          );
          state.finalOutput += "\n\n(Session ended - max turns reached)";
        }
      }
    } catch (error: any) {
      if (error instanceof SessionStoppedError || rt.signal.aborted) {
        if (state.shouldContinue) state.completionReason = "stopped";
      } else {
        // Unexpected error (e.g. a callback threw)
        logger.error(`Session error: ${error?.message}`);
        endWithError(state, error);
        try {
          await reportError(rt, { error: state.error!, turn: state.turnCount, phase: "session" });
        } catch (cbError: any) {
          logger.error(`onError callback failed: ${cbError?.message}`);
        }
      }
    }

    if (state.completionReason === "error" && !state.finalOutput) {
      state.finalOutput = "(no output)";
    }

    // Close the mailbox before buildResult() drains it into undeliveredMessages, so a
    // message injected later (e.g. from inside onComplete) is refused (inject() returns
    // false) instead of being pushed into an inbox nobody will read again.
    closed = true;
    const result = buildResult();
    try {
      if (sessionConfig.callbacks?.onComplete) {
        const completeInfo: SessionCompleteInfo = {
          finalOutput: result.finalOutput,
          totalTurns: result.totalTurns,
          completionReason: result.completionReason,
          taskResult: result.taskResult,
          suspendInfo: result.suspendInfo,
          usage: result.usage,
          ...(result.error ? { error: result.error } : {}),
        };
        await sessionConfig.callbacks.onComplete(sessionId, completeInfo);
      }
    } catch (cbError: any) {
      logger.error(`onComplete callback failed: ${cbError?.message}`);
    } finally {
      done = true;
      external?.removeEventListener("abort", onExternalAbort);
    }
    return result;
  })();

  const settled = promise.then(
    () => undefined,
    () => undefined,
  );

  return {
    sessionId,
    initialMessage: derivedInitialMessage,
    promise,
    then: <T>(
      onfulfilled?: (value: AgentSessionResult) => T | Promise<T>,
      onrejected?: (reason: any) => T | Promise<T>,
    ) => promise.then(onfulfilled, onrejected),
    stop: (): Promise<void> => {
      if (done) return Promise.resolve();
      if (!controller.signal.aborted) {
        logger.info(`Stop requested for session ${sessionId}`);
        controller.abort(new SessionStoppedError());
      }
      return settled;
    },
    inject: (message: string | Message): boolean => {
      if (done || closed) return false;
      rt.inbox.push(typeof message === "string" ? { role: "user", content: message } : message);
      return true;
    },
    get done() {
      return done;
    },
  };
}
