# agentic-loop

A lightweight, functional library for running agentic loops with LLMs, tool calling, and summarization support.

## Installation

```bash
npm install @itaylor/agentic-loop
```

Requires **AI SDK v7** (`ai@^7`) and a provider that implements `LanguageModelV4`
(e.g. `@ai-sdk/openai@^4`, `@ai-sdk/anthropic@^4`, `ai-sdk-ollama@^4`).
Upgrading from 0.4.x? See [Migrating from 0.4 (AI SDK v6) to 0.5 (AI SDK v7)](#migrating-from-04-ai-sdk-v6-to-05-ai-sdk-v7).

You'll also need an AI SDK provider package for whichever LLM you're using, e.g.:

```bash
npm install @ai-sdk/openai
# or @ai-sdk/anthropic, @ai-sdk/google, ai-sdk-ollama, etc.
```

## Quick Start

```typescript
import { runAgentSession } from "@itaylor/agentic-loop";
import { openai } from "@ai-sdk/openai";
import { z } from "zod";

// Simple case - await directly
const result = await runAgentSession(
  { languageModel: openai("gpt-4o") },
  {
    tools: {
      search: {
        description: "Search for information",
        inputSchema: z.object({ query: z.string() }),
        execute: async ({ query }) => ({ results: ["result1", "result2"] }),
      },
    },
  }
);

console.log(result.finalOutput);

// Advanced case - get sessionId immediately
const session = runAgentSession(modelConfig, sessionConfig);
console.log("Session started:", session.sessionId);
await logSessionStart(session.sessionId);
const result = await session.promise;
```

## Features

- **Multi-turn conversations** with automatic tool calling
- **Any AI SDK provider** (OpenAI, Anthropic, Google, Ollama, Mistral, and more, anything that is supported by AI SDK)
- **Built-in task completion** - agents call `task_complete` when done
- **Session suspension** - pause sessions to wait for external events (approval, async ops, etc.)
- **Session resumption** - continue from saved messages after crashes
- **Token management** - usage-driven summarization that keeps recent turns verbatim
- **Error handling** - classified LLM errors, bounded retries with backoff + jitter for transient failures
- **Cancellation** - `stop()` / `AbortSignal` abort in-flight LLM calls and tools; per-request and per-tool timeouts
- **Usage reporting** - running token totals and an `onUsage` callback for budget enforcement
- **Message injection** - `session.inject()` delivers messages to a running agent
- **Anthropic prompt caching** - opt-in `promptCaching: true`
- **Idle detection** - nudges agents stuck in thinking loops
- **Event callbacks** - hooks for logging, persistence, monitoring
- **Functional design** - no classes, pure functions

## API

### `runAgentSession(modelConfig, sessionConfig): AgentSession`

Returns immediately with session object containing `sessionId`, `initialMessage`, `promise`, `stop()` and `inject()`.
The session object is "thenable" - you can await it directly.

**ModelConfig:**
```typescript
{
  languageModel: LanguageModel;                   // Any AI SDK v7 LanguageModelV4 instance
  languageModelSettings?: LanguageModelSettings;  // Applied to every agent LLM call
  summaryLanguageModel?: LanguageModel;           // Optional separate model for summarization
  summaryLanguageModelSettings?: LanguageModelSettings; // Settings for summary model only
}
```

`languageModel` accepts any AI SDK-compatible model instance:

```typescript
import { openai } from "@ai-sdk/openai";
import { anthropic } from "@ai-sdk/anthropic";
import { google } from "@ai-sdk/google";
import { ollama } from "ai-sdk-ollama";

{ languageModel: openai("gpt-4o") }
{ languageModel: anthropic("claude-opus-4-5") }
{ languageModel: google("gemini-2.0-flash") }
{ languageModel: ollama("llama3.2") }
```

`LanguageModelSettings` covers generation settings — `temperature`, `topP`, `topK`, `maxOutputTokens`,
`stopSequences`, `seed`, `reasoning`, `headers` and `providerOptions` — and is passed straight to `generateText`.
Request-level controls are configured on the session instead (`llmMaxRetries`, `llmTimeout`, `abortSignal`);
`maxRetries` / `timeout` in settings are ignored with a warning.

```typescript
// OpenAI reasoning effort
{ languageModelSettings: { providerOptions: { openai: { reasoningEffort: "high" } } } }

// Anthropic extended thinking
{ languageModelSettings: { providerOptions: { anthropic: { thinking: { type: "enabled", budgetTokens: 10000 } } } } }

// Cheap fast model for summarization, expensive reasoning model for agent work
{
  languageModel: anthropic("claude-opus-4-5"),
  languageModelSettings: { providerOptions: { anthropic: { thinking: { type: "enabled", budgetTokens: 10000 } } } },
  summaryLanguageModel: anthropic("claude-haiku-4-5"),
  summaryLanguageModelSettings: { temperature: 0 },
}
```

When `summaryLanguageModel` is not provided, summarization uses `languageModel` + `languageModelSettings`.
When `summaryLanguageModel` is provided, `summaryLanguageModelSettings` is fully independent — no fallback from the main settings.

**AgentSessionConfig:**
```typescript
{
  systemPrompt?: string;        // Optional — defaults to a generic helpful assistant prompt
  tools: Record<string, Tool>;
  sessionId?: string;           // Auto-generated if not provided
  messages?: Message[];         // Resume from saved messages (ignored if empty)
  turnCount?: number;           // When resuming: cumulative turns so far (persist result.totalTurns)
  initialMessage?: string;      // Starting message for fresh sessions (ignored if messages provided)

  maxTurns?: number;            // Turns per run (default: 50). A resume gets a fresh budget.
  maxTotalTurns?: number;       // Optional lifetime cap on the cumulative turn count

  tokenLimit?: number;          // Prompt size (tokens) that triggers summarization
  keepRecentTurns?: number;     // Turns kept verbatim when summarizing (default: 2)
  summaryChunkTokens?: number;  // Max tokens per summarizer call (default: tokenLimit / 2)

  llmTimeout?: number;          // Per-request LLM timeout (ms); excludes tool time
  toolTimeout?: number;         // Per-call tool timeout (ms)
  llmMaxRetries?: number;       // Retries for transient LLM errors (default: 3)
  llmRetryBaseDelayMs?: number; // Exponential backoff base (default: 1000)
  llmRetryMaxDelayMs?: number;  // Backoff cap (default: 30000)
  abortSignal?: AbortSignal;    // External cancellation (same as stop())

  promptCaching?: boolean;      // Anthropic prompt caching (default: false)

  logger?: Logger;              // Custom logger
  callbacks?: SessionCallbacks; // Event hooks
  metadata?: Record<string, any>;
}
```

**AgentSession:**
```typescript
{
  sessionId: string;                // Available immediately
  initialMessage: string;           // The message that started the session
  promise: Promise<AgentSessionResult>;
  then: (...) => ...;               // Makes it awaitable
  stop(): Promise<void>;            // Abort in-flight work; resolves when the loop exits
  inject(message: string | Message): boolean; // Queue a user message for the next turn
  readonly done: boolean;           // True once the loop has exited
}
```

**AgentSessionResult:**
```typescript
{
  sessionId: string;
  finalOutput: string;
  totalTurns: number;     // Cumulative, including resumed history
  turnsThisRun: number;
  completionReason: "task_complete" | "max_turns" | "error" | "suspended" | "stopped";
  messages: Message[];
  taskResult?: any;    // Data from task_complete tool
  suspendInfo?: SessionSuspendInfo;  // Present if suspended
  usage: UsageTotals;  // Token totals for this run (see Usage Reporting)
  undeliveredMessages: Message[];    // inject()ed messages that were never delivered
  error?: Error;       // Present when completionReason is "error"
}
```

### Callbacks

All callbacks receive `sessionId` as first parameter:

```typescript
{
  onTurnStart?: (sessionId: string, turn: number) => void | Promise<void>;
  onAssistantMessage?: (sessionId: string, text: string, turn: number) => void | Promise<void>;
  onToolCall?: (sessionId: string, info: ToolCallInfo) => void | Promise<void>;
  onToolResult?: (sessionId: string, info: ToolResultInfo) => void | Promise<void>;
  onError?: (sessionId: string, info: ErrorInfo) => void | Promise<void>;
  onUsage?: (sessionId: string, info: UsageInfo) => void | Promise<void>;
  onComplete?: (sessionId: string, info: SessionCompleteInfo) => void | Promise<void>;
  onMessagesUpdate?: (sessionId: string, messages: Message[]) => void | Promise<void>;

  // Summarization callbacks (library handles the LLM call)
  onBeforeSummarize?: (sessionId: string, messages: Message[]) => Message[] | Promise<Message[]>;
  onAfterSummarize?: (sessionId: string, summarizedMessages: Message[]) => Message[] | Promise<Message[]>;

  // Suspension callback
  onSuspend?: (sessionId: string, info: SessionSuspendInfo) => void | Promise<void>;
}
```

### Messages

`Message` is the AI SDK model message type without `system`: `UserModelMessage | AssistantModelMessage | ToolModelMessage`.

```typescript
{ role: "user", content: "Hello!" }
{ role: "assistant", content: "Hi there!" }
{ role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input }] }
{ role: "tool", content: [{ type: "tool-result", toolCallId, toolName, output }] }
```

When the agent calls tools, the AI SDK produces an assistant message with `ToolCallPart`s followed by a
`tool` message with the results. Persist and restore `result.messages` as-is.

## Examples

### Basic Usage

```typescript
import { ollama } from "ai-sdk-ollama";

const result = await runAgentSession(
  { languageModel: ollama("qwen2.5:7b") },
  {
    tools: { /* your tools */ },
    initialMessage: "Summarize the three laws of thermodynamics.",
  }
);
```

### With Persistence

```typescript
const session = runAgentSession(modelConfig, {
  sessionId: generateId(),
  systemPrompt: "You are a specialized data analyst.",
  tools: myTools,
  callbacks: {
    onMessagesUpdate: async (sessionId, messages) => {
      await db.saveMessages(sessionId, messages);
    },
    onComplete: async (sessionId, info) => {
      await db.markComplete(sessionId, info);
    },
  },
});

console.log("Tracking session:", session.sessionId);
const result = await session.promise;
```

### Resume After Crash

```typescript
// Server crashed, restarting...
const saved = await db.loadSession("session-123"); // { messages, totalTurns }

const session = runAgentSession(modelConfig, {
  sessionId: "session-123",     // Same ID
  messages: saved.messages,     // Continue from here
  turnCount: saved.totalTurns,  // Optional: keep the cumulative turn count
  systemPrompt: "...",
  tools: myTools,
  maxTurns: 50,                 // Budget for this run (not lifetime)
});

const result = await session.promise;
```

### With MCP Tools

```typescript
import { createMCPClient } from "@ai-sdk/mcp";

const mcpClient = await createMCPClient({ /* config */ });
const mcpTools = await mcpClient.tools();

const result = await runAgentSession(modelConfig, {
  tools: mcpTools,  // Pass MCP tools directly
  // ...
});

await mcpClient.close();
```

If you want to give your agent code editing capabilities (read/write files, search, apply patches, etc.), consider using [agent-mcp](https://github.com/itaylor/agent-mcp) — a fast stdio MCP server providing file system navigation, text search, code analysis, and patch application.

```typescript
import { Experimental_StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import { createMCPClient } from "@ai-sdk/mcp";

const transport = new Experimental_StdioMCPTransport({
  command: "/path/to/agent-mcp",
  args: ["/path/to/your/repo"],
});

const mcpClient = await createMCPClient({ transport });
const mcpTools = await mcpClient.tools();

const result = await runAgentSession(modelConfig, {
  tools: mcpTools,
  initialMessage: "Review the codebase and fix any TypeScript errors you find.",
});

await mcpClient.close();
```

### Get SessionId Immediately

```typescript
const session = runAgentSession(modelConfig, sessionConfig);

// SessionId available right away
await monitoring.startTracking(session.sessionId);
await logSessionStart(session.sessionId, session.initialMessage);

// Then wait for completion
const result = await session.promise;
```

### Token Summarization

When the prompt grows past `tokenLimit`, the older part of the history is summarized and the most
recent `keepRecentTurns` turns are kept verbatim:

```typescript
const result = await runAgentSession(modelConfig, {
  tools: myTools,
  tokenLimit: 100_000,   // tokens
  keepRecentTurns: 3,    // default 2
  callbacks: {
    // Receives the OLDER messages that are about to be summarized
    onBeforeSummarize: async (sessionId, older) => older.filter(isInteresting),
    // Receives [summary user message, ...recent turns]; return the history to continue with
    onAfterSummarize: async (sessionId, compacted) => [pinnedContext, ...compacted],
  },
});
```

**How it works:**
1. Before each LLM call the prompt size is measured: the provider-reported `usage.inputTokens` of the
   previous call plus an estimate of messages added since. Without usage (first call, resumed history,
   providers that don't report it) it falls back to a ~4 chars/token estimate of system prompt + tool
   schemas + messages.
2. If it exceeds `tokenLimit`, the history is split so the last `keepRecentTurns` turns (with their tool
   calls and results kept together) stay verbatim.
3. `onBeforeSummarize(sessionId, older)` may filter the older messages.
4. The older messages are summarized with `summaryLanguageModel` (or the main model). Large histories are
   summarized in chunks of `summaryChunkTokens`, each call refining the previous summary.
5. The new history is one user message containing the summary followed by the recent turns;
   `onAfterSummarize` may modify it. The history never ends on an assistant message (Anthropic treats
   that as prefill); a "Please continue." user message is appended if needed.
6. If a call fails with a context-length error, the history is compacted and the call retried once.

Summarization calls count towards `usage` (`source: "summarization"` in `onUsage`).

### Stopping, Timeouts and Cancellation

```typescript
const session = runAgentSession(modelConfig, {
  tools,
  llmTimeout: 120_000,  // per LLM request (each retry attempt); tool time not included
  toolTimeout: 30_000,  // per tool call
  abortSignal: request.signal, // optional external cancellation
});

// later…
await session.stop(); // aborts the in-flight LLM request and running tools
const result = await session; // completionReason: "stopped"
```

- `stop()` resolves once the loop has exited, immediately if it already has.
- The session's signal is forwarded by the AI SDK to every tool as `options.abortSignal`; with `toolTimeout`
  it also fires when the tool times out. A tool that ignores the signal is still failed (reported to the
  model as a tool error), though its underlying work keeps running in the background.
- A timed-out LLM request is aborted (no tools from it run) and retried as a transient error.

### Usage Reporting

```typescript
const session = runAgentSession(modelConfig, {
  tools,
  callbacks: {
    onUsage: (sessionId, { source, usage, totals }) => {
      if (totals.inputTokens + totals.outputTokens > BUDGET) void session.stop();
    },
  },
});
const { usage } = await session;
// { inputTokens, outputTokens, totalTokens, cachedInputTokens, cacheWriteInputTokens,
//   reasoningTokens, llmCalls, turns, summarizations }
```

Totals cover every successful LLM call of this run, including summarization calls. Token fields are 0 when
the provider does not report them.

### Injecting Messages

`session.inject(message)` queues a user message (a string or a `Message`) that is appended at the start of
the next turn. It returns `false` once the session has finished its last turn (including while the
`onComplete` callback is running), so a `true` return always means the message will either be
delivered or appear in `result.undeliveredMessages`, which an orchestrator can use to re-route it.

```typescript
const session = runAgentSession(modelConfig, { tools, initialMessage: "Work on task X" });
teamBus.on("message", (text) => session.inject(`Message from teammate: ${text}`));
```

### Prompt Caching (Anthropic)

`promptCaching: true` marks the system prompt and the last message of every request with
`providerOptions.anthropic.cacheControl = { type: "ephemeral" }`, so each turn reads the previous turn's
prefix from the cache. The options are namespaced under `anthropic`, so other providers ignore them, and
the markers are not stored in `result.messages`. Cache reads/writes show up as `usage.cachedInputTokens` /
`usage.cacheWriteInputTokens`.

## Built-in Tools

### task_complete

Every session includes this tool automatically:

```typescript
// Agent calls this internally:
task_complete({
  summary: "Completed the analysis",
  result: { findings: [...] }
})
```

Signals graceful completion with `completionReason: "task_complete"`.

## Session Suspension

Agents can suspend their session to wait for external events (human approval, async operations, etc.). The session stops cleanly and can be resumed later, even after server restarts.

### Creating a Suspendable Tool

Any tool can suspend a session by returning a special `__suspend__` signal:

```typescript
const result = await runAgentSession(modelConfig, {
  systemPrompt: "You are a helpful assistant that needs approval.",
  initialMessage: "Please request approval to proceed.",
  tools: {
    request_approval: {
      description: "Request approval from a human. Your session will pause until they respond.",
      inputSchema: z.object({
        action: z.string().describe("The action that needs approval"),
        reason: z.string().describe("Why this action is needed"),
      }),
      execute: async (args) => {
        // Store the approval request somewhere
        await db.createApprovalRequest(args);
        
        // Return suspension signal
        return {
          __suspend__: true,
          reason: "waiting_for_approval",
          data: {
            action: args.action,
            requestId: generateId(),
          },
        };
      },
    },
  },
  callbacks: {
    onSuspend: async (sessionId, info) => {
      console.log(`Session ${sessionId} suspended: ${info.reason}`);
      // Save suspension state to database
      await db.saveSuspendedSession(sessionId, info);
    },
  },
});

// Session stopped with completionReason: "suspended"
console.log(result.completionReason); // "suspended"
console.log(result.suspendInfo); // { reason: "waiting_for_approval", data: {...}, turn: 1 }
```

### Resuming a Suspended Session

To resume, simply call `runAgentSession` again with the saved messages plus the response:

```typescript
// Later, when approval arrives...
const suspendedSession = await db.loadSuspendedSession(sessionId);

const result = await runAgentSession(modelConfig, {
  sessionId: sessionId,  // Same session ID
  systemPrompt: "You are a helpful assistant that needs approval.",
  messages: [
    ...suspendedSession.messages,  // All previous messages
    {
      role: "user",
      content: "Approval granted! You may proceed. Call task_complete when done.",
    },
  ],
  tools: {}, // Same tools or empty if no longer needed
});

// Agent continues from where it left off
console.log(resumedResult.completionReason); // "task_complete"
```

### Persistence Across Restarts

The suspension state is just data - it survives server restarts:

```typescript
// Before restart - save everything
const result = await runAgentSession(modelConfig, config);
if (result.completionReason === "suspended") {
  await fs.writeFile(`sessions/${result.sessionId}.json`, JSON.stringify({
    sessionId: result.sessionId,
    messages: result.messages,
    suspendInfo: result.suspendInfo,
  }));
}

// --- SERVER RESTART ---

// After restart - load and resume
const saved = JSON.parse(await fs.readFile(`sessions/${sessionId}.json`));
const resumedResult = await runAgentSession(modelConfig, {
  sessionId: saved.sessionId,
  messages: [
    ...saved.messages,
    { role: "user", content: "External data has arrived: {...}" },
  ],
  // ... rest of config
});
```

### Use Cases

- **Human approval workflows** - Agent requests permission, waits for response
- **Async API calls** - Wait for webhook callbacks or long-running operations
- **Multi-agent coordination** - Agent asks another agent a question, blocks until answered
- **Rate limiting** - Suspend when rate limited, resume when quota refreshes
- **Scheduled operations** - Suspend until a specific time

### Multiple Suspensions

Sessions can suspend and resume multiple times:

```typescript
let result = await runAgentSession(modelConfig, config);

// First suspension
assert.equal(result.completionReason, "suspended");
result = await runAgentSession(modelConfig, {
  messages: [...result.messages, { role: "user", content: "Step 1 done" }],
  // ...
});

// Second suspension
assert.equal(result.completionReason, "suspended");
result = await runAgentSession(modelConfig, {
  messages: [...result.messages, { role: "user", content: "Step 2 done" }],
  // ...
});

// Final completion
assert.equal(result.completionReason, "task_complete");
```

See [examples/suspension.ts](./examples/suspension.ts) for complete working examples.

## Error Handling

- **Transient LLM errors** (429, 408, 5xx, network errors, `llmTimeout`) are retried up to `llmMaxRetries`
  times with exponential backoff plus jitter (`llmRetryBaseDelayMs`, capped at `llmRetryMaxDelayMs`;
  `Retry-After` headers are honored). The AI SDK's own retry is disabled (`maxRetries: 0`), so these are
  the only retries.
- **Non-retryable LLM errors** (400, 401/403, other 4xx, context-length after one compaction attempt, or
  retries exhausted) end the session with `completionReason: "error"` and `result.error` set to the
  original error. Error text is never added to the conversation.
- **Tool parsing errors** are reported to the agent for correction (`phase: "tool_call"`).
- **Tool execution errors / timeouts** are returned to the model as tool errors and reported via `onError`
  (`phase: "tool_execution"`).

```typescript
const result = await runAgentSession(modelConfig, {
  llmTimeout: 60000,
  toolTimeout: 30000,
  llmMaxRetries: 5,
  callbacks: {
    onError: async (sessionId, info) => {
      // info.phase, info.errorKind ("rate_limit" | "server" | "network" | "timeout" |
      //   "context_overflow" | "auth" | "invalid_request" | "unknown"), info.attempt, info.willRetry
      await monitoring.logError(sessionId, info);
    },
  },
});
if (result.completionReason === "error") console.error(result.error);
```

## Idle Detection

The loop never sends a history that ends with an assistant message. If the agent replies with text but
no tool calls, the next turn adds "Please continue."; after 2 such idle turns it sends a reminder instead:

```
REMINDER: If you have completed your task, you must call the task_complete
tool with a summary. If you are not done yet, please continue working.
```

## Migrating from 0.4 (AI SDK v6) to 0.5 (AI SDK v7)

1. Upgrade `ai` to `^7` and your provider packages to their v7-compatible majors
   (`@ai-sdk/openai@^4`, `@ai-sdk/anthropic@^4`, `ai-sdk-ollama@^4`, …). Models are now `LanguageModelV4`.
2. Handle the new `completionReason: "stopped"` (previously `stop()` reported `"max_turns"`).
3. LLM errors no longer turn into "ERROR: … Please try again." user messages: transient errors are retried,
   others end the session with `"error"`. Tune with `llmMaxRetries` / `llmRetryBaseDelayMs`.
4. `maxTurns` is now per run. When resuming, pass `turnCount: previousResult.totalTurns` to keep the
   cumulative count, and `maxTotalTurns` if you want a lifetime cap.
5. Remove `maxRetries` / `timeout` from `languageModelSettings` (they never took effect); use
   `llmMaxRetries` / `llmTimeout`.
6. Summarization keeps recent turns verbatim and produces a single summary user message;
   `onBeforeSummarize` receives only the older messages.
7. `Message` now includes `role: "tool"` messages.

## Architecture

**Functional design** - Pure functions, no classes
**Event-driven** - Callbacks for all state changes
**Provider-agnostic** - Works with any AI SDK provider
**Minimal dependencies** - No MCP, no file I/O, no frameworks
**Separation of concerns** - Library handles loop, caller handles tools/persistence

## Development

```bash
npm run build      # clean + compile to dist/
npm run typecheck  # src and tests
npm test           # all tests: mock-model tests + live-LLM tests
```

The live-LLM tests use, in order of precedence: an OpenAI-compatible server
(`AI_BASE_URL`, `AI_MODEL`, optional `AI_API_KEY`), OpenAI (`OPENAI_API_KEY`, default gpt-6-luna, override with `OPENAI_TEST_MODEL`),
or a local Ollama `gpt-oss:20b-128k`:

```bash
AI_BASE_URL=http://127.0.0.1:8080/v1 AI_MODEL=qwen3.8-27b npm test
```

## License

MIT
