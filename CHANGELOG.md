# Changelog

## 0.5.1

### Fixed

- `inject()` no longer silently drops messages injected after the session's last turn (for example
  from inside `onComplete`). Previously it returned `true` even though the inbox had already been
  drained into `result.undeliveredMessages`, so the message was lost. It now returns `false` once
  the session starts building its result: a `true` return always means the message is delivered
  or reported in `undeliveredMessages`.

## 0.5.0

### Breaking changes

- **AI SDK v7 required.** Peer stack is now `ai@^7`, `@ai-sdk/provider@^4`, `@ai-sdk/provider-utils@^5`.
  Models must implement `LanguageModelV4` (e.g. `@ai-sdk/openai@^4`, `@ai-sdk/anthropic@^4`,
  `ai-sdk-ollama@^4`). The re-exported `LanguageModel` type is now `LanguageModelV4`.
- **New completion reason `"stopped"`.** `stop()` and an aborted `abortSignal` now end the session with
  `completionReason: "stopped"` (previously `stop()` reported `"max_turns"`).
- **Changed LLM error semantics.** Errors are no longer pushed into the conversation as
  `"ERROR: … Please try again."` user messages. Transient errors (429, 408, 5xx, network, timeout) are
  retried with exponential backoff + jitter (`llmMaxRetries`, default 3; `llmRetryBaseDelayMs`, default
  1000; `llmRetryMaxDelayMs`, default 30000; `Retry-After` honored). Non-retryable errors (400, 401/403,
  other 4xx, context length after one compaction attempt) and exhausted retries end the session with
  `completionReason: "error"` and `result.error` set to the original error. The AI SDK's own retry is
  disabled (`maxRetries: 0`) so retries are not multiplied.
- **`maxTurns` is now a per-run budget.** Each `runAgentSession` call (including a resume) may execute up to
  `maxTurns` turns, so resuming a long history no longer exits immediately with `"max_turns"`. Use the new
  `maxTotalTurns` for a lifetime cap. `result.totalTurns` stays cumulative; `result.turnsThisRun` is new.
- **Resume turn count.** The initial turn count is no longer guessed as `messages.length / 2`. Pass
  `turnCount` (persist `result.totalTurns`), otherwise it is the number of assistant messages.
- **`LanguageModelSettings` no longer includes `maxRetries` or `timeout`.** They were merged into provider
  call options by `defaultSettingsMiddleware` and silently had no effect. Use `llmMaxRetries` and
  `llmTimeout` on the session config; if still passed they are ignored with a logged warning. Settings are
  now passed directly to `generateText` (no middleware).
- **`llmTimeout` semantics.** It is now a per-request timeout (each attempt) that actually aborts the HTTP
  request via `AbortSignal`; tools from a timed-out response never run. Tool execution time is not counted.
  Previously a `Promise.race` left the request (and its tools) running.
- **Summarization output changed.** The compacted history is now one user message containing the summary
  followed by the last `keepRecentTurns` (default 2) turns verbatim, instead of a
  `"Previous conversation summary:"` user message + assistant summary. `onBeforeSummarize` receives only
  the older messages being summarized; `onAfterSummarize` receives `[summary, ...recentTurns]`.
- **The loop never sends a history ending with an assistant message** (Anthropic treats it as prefill). A
  text-only reply is followed by a `"Please continue."` user message (or the idle reminder on the second
  idle turn), including when resuming from a history that ends with an assistant message.
- **`Message`** is now `UserModelMessage | AssistantModelMessage | ToolModelMessage` from `ai`, which
  adds the `tool` role (tool results were already present in histories).
- `ErrorInfo.phase` adds `"summarization"` and `"session"`; `SessionCompleteInfo` adds `usage` and `error`.

### Added

- `AgentSessionConfig.abortSignal`: external cancellation; each session owns its own `AbortController`,
  whose signal is passed to `generateText` and forwarded by the SDK to every tool's `execute`.
- `toolTimeout` is now implemented: each tool call gets an abort signal that fires on timeout, and a tool
  that ignores it is failed with a `ToolTimeoutError` reported to the model and to `onError`.
- `stop()` aborts the in-flight LLM request and running tools, and resolves immediately if the loop has
  already exited. `session.done` tells whether the loop has exited.
- `session.inject(message)`: queue a user message that is delivered at the start of the next turn.
  Messages still queued at the end are returned in `result.undeliveredMessages`.
- Usage reporting: `result.usage` / `SessionCompleteInfo.usage` totals (`inputTokens`, `outputTokens`,
  `totalTokens`, `cachedInputTokens`, `cacheWriteInputTokens`, `reasoningTokens`, `llmCalls`, `turns`,
  `summarizations`) and an `onUsage(sessionId, { source, turn, usage, totals })` callback, which also
  covers summarization calls.
- Summarization is triggered from the provider-reported `usage.inputTokens` of the last call (plus an
  estimate of messages added since), falling back to an estimate that includes the system prompt and tool
  schemas. New options `keepRecentTurns` and `summaryChunkTokens`; large histories are summarized in
  chunks. A context-length error triggers one compaction and retry.
- `promptCaching: true`: opt-in Anthropic prompt caching (system prompt + last message marked with
  `cacheControl: { type: "ephemeral" }`).
- Tool execution errors are now reported via `onError` with `phase: "tool_execution"`.
- `ErrorInfo` now carries `errorKind`, `retryable`, `attempt` and `willRetry` for LLM errors.
- Exports: `classifyLLMError`, `LLMTimeoutError`, `ToolTimeoutError`, `SessionStoppedError`, and types
  `CompletionReason`, `LLMErrorKind`, `UsageTotals`, `UsageInfo`, `LanguageModelSettings`,
  `LanguageModelUsage`, `ToolContent`.

### Internal

- Uses `instructions` instead of the deprecated `system` option of `generateText`.
- Code split into `agent-session.ts` (loop), `llm.ts` (timeout middleware and retries; ready to get a
  `wrapStream` counterpart for streaming), `compaction.ts`, `tools.ts` and `errors.ts`. No module-level
  mutable state.
- `npm run build` now cleans `dist/` first, and `prepack` rebuilds, so stale build output can't be
  published.
- `npm test` runs the whole suite: new deterministic mock-model tests (`MockLanguageModelV4` from
  `ai/test`) plus the live-LLM tests, which can be pointed at any OpenAI-compatible server with
  `AI_BASE_URL` / `AI_MODEL` / `AI_API_KEY`. Live tests send `reasoning_effort=low` by default
  (override with `AI_REASONING_EFFORT`, or `default` to send nothing).
- All dependencies upgraded to latest, including TypeScript 7, `@types/node` 26, `tsx` 4.23 and
  `zod` 4.6. `tsconfig.json` now uses `module`/`moduleResolution: "NodeNext"` (TypeScript 7 removed
  `node10` resolution) and lists `types: ["node"]` (TypeScript 7 no longer auto-includes `@types`).
