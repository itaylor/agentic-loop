// Core types for the agentic loop library

import type {
  Tool,
  LanguageModelCallOptions,
  LanguageModelUsage,
  UserModelMessage,
  AssistantModelMessage,
  ToolModelMessage,
} from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { JSONObject } from "@ai-sdk/provider";
import type {
  UserContent,
  AssistantContent,
  ToolContent,
  TextPart,
  ImagePart,
  FilePart,
  ToolCallPart,
  ToolResultPart,
} from "@ai-sdk/provider-utils";

/**
 * Generation settings passed to every LLM call (temperature, topP, topK,
 * maxOutputTokens, stopSequences, seed, reasoning, headers, providerOptions).
 *
 * Request-level controls are NOT part of this type: retries are configured with
 * `AgentSessionConfig.llmMaxRetries` / `llmRetryBaseDelayMs`, the per-call timeout
 * with `AgentSessionConfig.llmTimeout`, and cancellation with
 * `AgentSessionConfig.abortSignal` / `session.stop()`.
 * (`maxRetries` and `timeout` were accepted here before 0.5.0 but silently had
 * no effect; if they are still passed at runtime they are ignored with a warning.)
 */
export type LanguageModelSettings = LanguageModelCallOptions & {
  /** Additional HTTP headers sent with each request (HTTP-based providers only). */
  headers?: Record<string, string | undefined>;
  /**
   * Provider-specific options, e.g. `{ openai: { reasoningEffort: "high" } }`
   * or `{ anthropic: { thinking: { type: "enabled", budgetTokens: 10000 } } }`.
   */
  providerOptions?: Record<string, JSONObject>;
};

// Re-export the AI SDK types for convenience
export type {
  LanguageModelV4 as LanguageModel,
  LanguageModelUsage,
  UserContent,
  AssistantContent,
  ToolContent,
  TextPart,
  ImagePart,
  FilePart,
  ToolCallPart,
  ToolResultPart,
};

/**
 * Configuration for the LLM model provider
 */
export interface ModelConfig {
  /** A pre-configured AI SDK LanguageModelV4 instance (AI SDK v7 providers) */
  languageModel: LanguageModelV4;
  /** Settings applied to every main agent LLM call (temperature, topP, providerOptions, etc.). */
  languageModelSettings?: LanguageModelSettings;
  /**
   * Optional separate model to use for summarization.
   * Falls back to languageModel + languageModelSettings when not provided.
   */
  summaryLanguageModel?: LanguageModelV4;
  /**
   * Settings for the summary model. Only used when summaryLanguageModel is provided.
   * Fully independent from languageModelSettings.
   */
  summaryLanguageModelSettings?: LanguageModelSettings;
}

/**
 * A message in the conversation history. These are the AI SDK model message
 * types (minus `system`): user messages, assistant messages (text and/or tool
 * calls) and tool messages (tool results).
 */
export type Message = UserModelMessage | AssistantModelMessage | ToolModelMessage;

/** Why a session ended */
export type CompletionReason =
  | "task_complete"
  | "max_turns"
  | "error"
  | "suspended"
  | "stopped";

/** Classification of an LLM call failure */
export type LLMErrorKind =
  | "rate_limit"
  | "server"
  | "network"
  | "timeout"
  | "context_overflow"
  | "auth"
  | "invalid_request"
  | "unknown";

/**
 * Information about a tool call
 */
export interface ToolCallInfo {
  toolName: string;
  args: any;
  turn: number;
}

/**
 * Information about a tool result
 */
export interface ToolResultInfo {
  toolName: string;
  result: any;
  turn: number;
}

/**
 * Error information
 */
export interface ErrorInfo {
  error: Error;
  turn: number;
  phase: "llm" | "tool_call" | "tool_execution" | "summarization" | "session";
  /** For LLM / summarization errors: the classification of the failure */
  errorKind?: LLMErrorKind;
  /** For LLM / summarization errors: whether the error class is retryable */
  retryable?: boolean;
  /** For LLM / summarization errors: 1-based attempt number that failed */
  attempt?: number;
  /** For LLM / summarization errors: whether the library will retry the call */
  willRetry?: boolean;
}

/**
 * Information about a session suspension
 */
export interface SessionSuspendInfo {
  reason: string;
  data?: any; // Arbitrary data about why/what we're waiting for
  turn: number;
}

/**
 * Running usage totals for a session run (summed over every LLM call, including
 * summarization calls). Token fields are 0 when the provider did not report them.
 */
export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Input tokens read from the provider's prompt cache */
  cachedInputTokens: number;
  /** Input tokens written to the provider's prompt cache */
  cacheWriteInputTokens: number;
  /** Reasoning tokens (subset of outputTokens) where reported */
  reasoningTokens: number;
  /** Number of successful LLM calls (agent turns + summarization calls) */
  llmCalls: number;
  /** Number of agent turns that produced a response in this run */
  turns: number;
  /** Number of history compactions (summarizations) performed in this run */
  summarizations: number;
}

/**
 * Usage information for a single LLM call, passed to `onUsage`
 */
export interface UsageInfo {
  /** Which kind of call produced this usage */
  source: "turn" | "summarization";
  /** Turn number (cumulative) during which the call happened */
  turn: number;
  /** Raw AI SDK usage for this call */
  usage: LanguageModelUsage;
  /** Running totals after adding this call */
  totals: UsageTotals;
}

/**
 * Session completion info
 */
export interface SessionCompleteInfo {
  finalOutput: string;
  totalTurns: number;
  completionReason: CompletionReason;
  taskResult?: any;
  suspendInfo?: SessionSuspendInfo;
  usage: UsageTotals;
  error?: Error;
}

/**
 * Logging interface - pass your own implementation or use defaults
 */
export interface Logger {
  error: (message: string, ...args: any[]) => void;
  info: (message: string, ...args: any[]) => void;
  trace: (message: string, ...args: any[]) => void;
}

/**
 * Session event callbacks
 * All callbacks receive sessionId as first parameter for easy persistence
 */
export interface SessionCallbacks {
  /** Called when a new turn starts */
  onTurnStart?: (sessionId: string, turn: number) => void | Promise<void>;

  /** Called when the assistant produces a text response */
  onAssistantMessage?: (
    sessionId: string,
    text: string,
    turn: number,
  ) => void | Promise<void>;

  /** Called for each tool call the model made (after the SDK executed it) */
  onToolCall?: (sessionId: string, info: ToolCallInfo) => void | Promise<void>;

  /** Called when a tool call completes */
  onToolResult?: (
    sessionId: string,
    info: ToolResultInfo,
  ) => void | Promise<void>;

  /** Called when an error occurs (including each failed LLM attempt that will be retried) */
  onError?: (sessionId: string, info: ErrorInfo) => void | Promise<void>;

  /**
   * Called after every successful LLM call (agent turns and summarization calls)
   * with that call's usage and the running totals. Call `session.stop()` from here
   * to enforce a token/cost budget.
   */
  onUsage?: (sessionId: string, info: UsageInfo) => void | Promise<void>;

  /** Called when the session completes */
  onComplete?: (
    sessionId: string,
    info: SessionCompleteInfo,
  ) => void | Promise<void>;

  /** Called when message history is updated (after each turn) */
  onMessagesUpdate?: (
    sessionId: string,
    messages: Message[],
  ) => void | Promise<void>;

  /**
   * Called before summarization with the OLDER part of the history that is about
   * to be summarized (the most recent `keepRecentTurns` turns are kept verbatim and
   * are not included). Return the messages that should actually be summarized.
   */
  onBeforeSummarize?: (
    sessionId: string,
    messages: Message[],
  ) => Message[] | Promise<Message[]>;

  /**
   * Called after summarization with the new history: a user message containing the
   * summary, followed by the verbatim recent turns. Return the (possibly modified)
   * history to continue with.
   */
  onAfterSummarize?: (
    sessionId: string,
    summarizedMessages: Message[],
  ) => Message[] | Promise<Message[]>;

  /**
   * Called when the session is suspended (agent is blocked waiting for something)
   * The session has stopped and its state is in the result.
   * To resume, call runAgentSession again with messages from the result,
   * optionally adding a message with the information the agent was waiting for.
   */
  onSuspend?: (
    sessionId: string,
    info: SessionSuspendInfo,
  ) => void | Promise<void>;
}

/**
 * Default system prompt used when no systemPrompt is provided
 */
export const DEFAULT_SYSTEM_PROMPT =
  "You are a helpful assistant. You complete any tasks given to you and when finished, you call `task_complete` with a summary and any applicable results.";

/**
 * Configuration for an agent session
 */
export interface AgentSessionConfig {
  /**
   * System prompt for the agent.
   * Defaults to a generic helpful assistant prompt if not provided.
   */
  systemPrompt?: string;

  /** Tools available to the agent (including any MCP tools) */
  tools: Record<string, Tool>;

  /** Session ID for tracking and persistence (passed to all callbacks) */
  sessionId?: string;

  /**
   * Resume from previously saved messages (for crash recovery or resuming after suspension).
   * When provided, the session continues from this message history.
   * Mutually exclusive with initialMessage — if messages is provided, initialMessage is ignored.
   */
  messages?: Message[];

  /**
   * When resuming, the cumulative turn count of the previous run(s)
   * (persist `result.totalTurns`). If omitted, it is derived from the number of
   * assistant messages in `messages` (an undercount after summarization).
   */
  turnCount?: number;

  /** Initial user message to start a fresh session (ignored if messages provided) */
  initialMessage?: string;

  /**
   * Maximum number of turns to execute in THIS run (default: 50). Each call to
   * runAgentSession, including a resume, gets a fresh budget of maxTurns turns.
   */
  maxTurns?: number;

  /**
   * Optional lifetime cap on the cumulative turn count (including turns from
   * resumed history, see `turnCount`). The session ends with "max_turns" when reached.
   */
  maxTotalTurns?: number;

  /**
   * Prompt size (in tokens) above which the older history is summarized.
   * Measured from the provider-reported `inputTokens` of the last call plus an
   * estimate of messages added since; falls back to a ~4 chars/token estimate of
   * system prompt + tool schemas + messages when usage is not available.
   */
  tokenLimit?: number;

  /** Number of most recent turns kept verbatim when summarizing (default: 2) */
  keepRecentTurns?: number;

  /**
   * Max size (tokens, estimated) of each chunk sent to the summarizer. Larger
   * histories are summarized incrementally chunk by chunk.
   * Default: half of tokenLimit (minimum 1000).
   */
  summaryChunkTokens?: number;

  /**
   * Timeout in milliseconds for each individual LLM request (one attempt). Does not
   * include tool execution time. A timed-out request is aborted (the HTTP request is
   * cancelled and no tools from it run) and treated as a transient error.
   */
  llmTimeout?: number;

  /**
   * Timeout in milliseconds for each tool execution. The tool receives an
   * `abortSignal` that fires on timeout (or on stop); if the tool does not settle,
   * the call is reported to the model as a failed tool call.
   */
  toolTimeout?: number;

  /**
   * Retries for transient LLM failures (429, 408, 5xx, network errors, timeouts).
   * Default: 3. The AI SDK's own retry is disabled (maxRetries: 0) so this is the
   * only retry layer.
   */
  llmMaxRetries?: number;

  /** Base delay for exponential backoff with jitter between retries (default: 1000ms) */
  llmRetryBaseDelayMs?: number;

  /** Maximum delay between retries (default: 30000ms). Retry-After headers are honored up to this cap. */
  llmRetryMaxDelayMs?: number;

  /**
   * Optional external cancellation. Aborting it is equivalent to calling
   * `session.stop()`: the in-flight LLM call and tools are aborted and the session
   * ends with completionReason "stopped".
   */
  abortSignal?: AbortSignal;

  /**
   * Opt-in Anthropic prompt caching: marks the system prompt and the last message
   * of each request with `cacheControl: { type: "ephemeral" }` via providerOptions.
   * The options are namespaced under `anthropic`, so other providers ignore them.
   */
  promptCaching?: boolean;

  /** Logger implementation (defaults to console) */
  logger?: Logger;

  /** Session event callbacks */
  callbacks?: SessionCallbacks;

  /** Additional session metadata (optional) */
  metadata?: Record<string, any>;
}

/**
 * Agent session handle returned immediately from runAgentSession
 * Can be awaited directly or access promise/metadata separately
 */
export interface AgentSession {
  /** Session ID (from config or auto-generated) */
  sessionId: string;

  /** Initial message that started/resumed the session */
  initialMessage: string;

  /** Promise that resolves when session completes */
  promise: Promise<AgentSessionResult>;

  /** Make the session object awaitable (thenable) */
  then: <T>(
    onfulfilled?: (value: AgentSessionResult) => T | Promise<T>,
    onrejected?: (reason: any) => T | Promise<T>,
  ) => Promise<T>;

  /**
   * Stop the session: aborts the in-flight LLM call and tool executions and ends
   * the session with completionReason "stopped". Resolves once the loop has exited
   * (immediately if it already has).
   */
  stop: () => Promise<void>;

  /**
   * Queue a user message for the agent. Queued messages are appended to the history
   * at the start of the next turn. Returns false once the session has finished its
   * last turn, including while onComplete runs (the message is not delivered). A true
   * return means the message is delivered or reported in result.undeliveredMessages.
   */
  inject: (message: string | Message) => boolean;

  /** True once the session loop has exited */
  readonly done: boolean;
}

/**
 * Result of running an agent session
 */
export interface AgentSessionResult {
  /** Session ID (from config or auto-generated) */
  sessionId: string;

  /** Final output text from the agent */
  finalOutput: string;

  /** Cumulative number of turns (including turns from resumed history) */
  totalTurns: number;

  /** Number of turns executed in this run */
  turnsThisRun: number;

  /** How the session completed */
  completionReason: CompletionReason;

  /** Full message history */
  messages: Message[];

  /** Result from task_complete tool if called */
  taskResult?: any;

  /** Suspension info if session was suspended */
  suspendInfo?: SessionSuspendInfo;

  /** Token usage totals for this run */
  usage: UsageTotals;

  /** Messages passed to inject() that were still queued when the session ended */
  undeliveredMessages: Message[];

  /** Error if session ended due to error */
  error?: Error;
}

/**
 * Internal state of an agent session
 */
export interface SessionState {
  messages: Message[];
  turnCount: number;
  turnsThisRun: number;
  finalOutput: string;
  shouldContinue: boolean;
  taskResult?: any;
  suspendInfo?: SessionSuspendInfo;
  completionReason: CompletionReason;
  error?: Error;
  usage: UsageTotals;
  /** inputTokens reported by the last main LLM call (undefined if unknown/stale) */
  lastInputTokens?: number;
  /** Number of messages in the history that the last main call was sent */
  lastInputMessageCount?: number;
}

/**
 * Default logger that uses console
 */
export const defaultLogger: Logger = {
  error: (message: string, ...args: any[]) => console.error(message, ...args),
  info: (message: string, ...args: any[]) => console.log(message, ...args),
  trace: (_message: string, ..._args: any[]) => {}, // No-op by default
};
