// Public API for @itaylor/agentic-loop

export { runAgentSession } from "./agent-session.js";

export type {
  ModelConfig,
  LanguageModel,
  LanguageModelSettings,
  LanguageModelUsage,
  Message,
  UserContent,
  AssistantContent,
  ToolContent,
  TextPart,
  ImagePart,
  FilePart,
  ToolCallPart,
  ToolResultPart,
  ToolCallInfo,
  ToolResultInfo,
  ErrorInfo,
  LLMErrorKind,
  CompletionReason,
  SessionCompleteInfo,
  SessionSuspendInfo,
  UsageTotals,
  UsageInfo,
  Logger,
  SessionCallbacks,
  AgentSessionConfig,
  AgentSessionResult,
  AgentSession,
} from "./types.js";

export { defaultLogger, DEFAULT_SYSTEM_PROMPT } from "./types.js";

export {
  classifyLLMError,
  LLMTimeoutError,
  ToolTimeoutError,
  SessionStoppedError,
} from "./errors.js";
export type { LLMErrorClassification } from "./errors.js";
