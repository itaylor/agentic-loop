// Deterministic tests for agent-session using AI SDK v7 mock models (no network).

import { describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert";
import { MockLanguageModelV4 } from "ai/test";
import { APICallError } from "ai";
import type { LanguageModelV4CallOptions, LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { z } from "zod";
import { runAgentSession } from "../../src/agent-session.js";
import { classifyLLMError, LLMTimeoutError, ToolTimeoutError } from "../../src/errors.js";
import { splitForCompaction, chunkMessages, SUMMARY_PREFIX } from "../../src/compaction.js";
import type { ErrorInfo, Message, UsageInfo } from "../../src/types.js";

const quiet = { error: () => {}, info: () => {}, trace: () => {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function usage(input = 10, output = 5, cacheRead = 0, reasoning = 0) {
  return {
    inputTokens: { total: input, noCache: input - cacheRead, cacheRead, cacheWrite: 0 },
    outputTokens: { total: output, text: output - reasoning, reasoning },
  };
}

let idCounter = 0;
function toolCall(toolName: string, input: unknown) {
  return {
    type: "tool-call" as const,
    toolCallId: `call-${++idCounter}`,
    toolName,
    input: JSON.stringify(input),
  };
}

type Content = LanguageModelV4GenerateResult["content"];
function reply(content: Content, u = usage()): LanguageModelV4GenerateResult {
  const hasTools = content.some((c) => c.type === "tool-call");
  return {
    content,
    finishReason: { unified: hasTools ? "tool-calls" : "stop", raw: undefined },
    usage: u,
    warnings: [],
  };
}
const complete = (summary = "done", result?: unknown, u?: ReturnType<typeof usage>) =>
  reply([toolCall("task_complete", { summary, result })], u);
const text = (t: string, u?: ReturnType<typeof usage>) => reply([{ type: "text", text: t }], u);

type Step =
  | LanguageModelV4GenerateResult
  | ((opts: LanguageModelV4CallOptions) => Promise<LanguageModelV4GenerateResult>);

/** Mock model that plays back a script of responses (last step repeats). */
function scripted(steps: Step[]) {
  let i = 0;
  return new MockLanguageModelV4({
    doGenerate: async (opts) => {
      const step = steps[Math.min(i++, steps.length - 1)];
      return typeof step === "function" ? step(opts) : step;
    },
  });
}

/** A doGenerate step that waits until aborted (or `ms`), honoring the signal. */
function hang(ms = 10_000, then: () => LanguageModelV4GenerateResult = () => text("late")) {
  return (opts: LanguageModelV4CallOptions) =>
    new Promise<LanguageModelV4GenerateResult>((resolve, reject) => {
      const t = setTimeout(() => resolve(then()), ms);
      opts.abortSignal?.addEventListener("abort", () => {
        clearTimeout(t);
        reject(opts.abortSignal!.reason ?? new Error("aborted"));
      });
    });
}

function apiError(statusCode: number | undefined, message = `HTTP ${statusCode}`, extra: any = {}) {
  return new APICallError({
    message,
    url: "http://mock/v1",
    requestBodyValues: {},
    statusCode,
    isRetryable: statusCode == null || statusCode === 429 || statusCode >= 500,
    ...extra,
  });
}

function promptText(opts: LanguageModelV4CallOptions): string {
  return JSON.stringify(opts.prompt);
}

const addTool = (calls: number[] = []) => ({
  description: "Add two numbers",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  execute: async ({ a, b }: { a: number; b: number }) => {
    calls.push(a + b);
    return { sum: a + b };
  },
});

describe("agent-session (mock model)", () => {
  describe("tool loop", () => {
    it("runs tools, feeds results back, and ends on task_complete", async () => {
      const calls: number[] = [];
      const model = scripted([
        reply([toolCall("add", { a: 2, b: 3 })]),
        complete("sum is 5", { sum: 5 }),
      ]);
      const toolResults: any[] = [];
      const result = await runAgentSession(
        { languageModel: model },
        {
          tools: { add: addTool(calls) },
          logger: quiet,
          callbacks: { onToolResult: (_id, info) => void toolResults.push(info) },
        },
      );
      assert.strictEqual(result.completionReason, "task_complete");
      assert.deepStrictEqual(result.taskResult, { sum: 5 });
      assert.strictEqual(result.finalOutput, "sum is 5");
      assert.deepStrictEqual(calls, [5]);
      assert.strictEqual(toolResults[0].toolName, "add");
      assert.strictEqual(result.totalTurns, 2);
      assert.strictEqual(result.turnsThisRun, 2);
      assert.deepStrictEqual(
        result.messages.map((m) => m.role),
        ["user", "assistant", "tool", "assistant", "tool", "user"],
      );
      // the second call saw the tool result
      assert.match(promptText(model.doGenerateCalls[1]), /"sum":5/);
      // SDK retries are disabled; we own retries
      assert.strictEqual(model.doGenerateCalls.length, 2);
    });

    it("never sends a history ending with an assistant message", async () => {
      const model = scripted([text("thinking..."), text("still thinking"), complete()]);
      const result = await runAgentSession(
        { languageModel: model },
        { tools: {}, logger: quiet },
      );
      assert.strictEqual(result.completionReason, "task_complete");
      for (const call of model.doGenerateCalls) {
        const last = call.prompt[call.prompt.length - 1];
        assert.notStrictEqual(last.role, "assistant");
      }
      // second idle turn gets the task_complete reminder
      assert.match(promptText(model.doGenerateCalls[2]), /REMINDER/);
    });

    it("passes generation settings to the model and ignores legacy request settings", async () => {
      const model = scripted([complete()]);
      const errors: string[] = [];
      await runAgentSession(
        {
          languageModel: model,
          languageModelSettings: { temperature: 0.3, maxRetries: 7, timeout: 5 } as any,
        },
        { tools: {}, logger: { ...quiet, error: (m: string) => void errors.push(m) } },
      );
      assert.strictEqual(model.doGenerateCalls[0].temperature, 0.3);
      assert.ok(errors.some((e) => /maxRetries\/timeout/.test(e)));
    });
  });

  describe("llmTimeout", () => {
    it("aborts the request and never runs tools from the timed-out response", async () => {
      let sideEffects = 0;
      let sawAbort = false;
      // provider that ignores the abort signal and returns a tool call late
      const model = scripted([
        async (opts) => {
          opts.abortSignal?.addEventListener("abort", () => (sawAbort = true));
          await sleep(300);
          return reply([toolCall("sideEffect", {})]);
        },
      ]);
      const errors: ErrorInfo[] = [];
      const result = await runAgentSession(
        { languageModel: model },
        {
          tools: {
            sideEffect: {
              description: "has side effects",
              inputSchema: z.object({}),
              execute: async () => {
                sideEffects++;
                return "ran";
              },
            },
          },
          llmTimeout: 50,
          llmMaxRetries: 0,
          logger: quiet,
          callbacks: { onError: (_id, e) => void errors.push(e) },
        },
      );
      assert.strictEqual(result.completionReason, "error");
      assert.ok(result.error instanceof LLMTimeoutError);
      assert.strictEqual(errors[0].errorKind, "timeout");
      assert.ok(sawAbort, "the request's AbortSignal should have fired");
      await sleep(350); // let the late response arrive
      assert.strictEqual(sideEffects, 0);
      // no error text pushed into the conversation
      assert.deepStrictEqual(result.messages.map((m) => m.role), ["user"]);
    });

    it("retries a timed-out request (timeouts are transient)", async () => {
      const model = scripted([hang(), complete()]);
      const result = await runAgentSession(
        { languageModel: model },
        { tools: {}, llmTimeout: 30, llmRetryBaseDelayMs: 1, logger: quiet },
      );
      assert.strictEqual(result.completionReason, "task_complete");
      assert.strictEqual(model.doGenerateCalls.length, 2);
      assert.strictEqual(result.totalTurns, 1);
    });

    it("does not count tool execution time against llmTimeout", async () => {
      const model = scripted([reply([toolCall("slow", {})]), complete()]);
      const result = await runAgentSession(
        { languageModel: model },
        {
          tools: {
            slow: {
              description: "slow",
              inputSchema: z.object({}),
              execute: async () => {
                await sleep(120);
                return "ok";
              },
            },
          },
          llmTimeout: 60,
          llmMaxRetries: 0,
          logger: quiet,
        },
      );
      assert.strictEqual(result.completionReason, "task_complete");
    });
  });

  describe("stop()", () => {
    it("before the first turn: no LLM call, reason stopped", async () => {
      const model = scripted([complete()]);
      const session = runAgentSession({ languageModel: model }, { tools: {}, logger: quiet });
      await session.stop();
      const result = await session;
      assert.strictEqual(result.completionReason, "stopped");
      assert.strictEqual(model.doGenerateCalls.length, 0);
    });

    it("during an LLM call: aborts the request and resolves", async () => {
      let aborted = false;
      const model = scripted([
        (opts) => {
          opts.abortSignal?.addEventListener("abort", () => (aborted = true));
          return hang()(opts);
        },
      ]);
      const session = runAgentSession({ languageModel: model }, { tools: {}, logger: quiet });
      await sleep(20);
      const t0 = Date.now();
      await session.stop();
      assert.ok(Date.now() - t0 < 500, "stop should resolve promptly");
      const result = await session;
      assert.strictEqual(result.completionReason, "stopped");
      assert.ok(aborted);
      assert.strictEqual(session.done, true);
    });

    it("during tool execution: the tool's abortSignal fires", async () => {
      let toolSignal: AbortSignal | undefined;
      const model = scripted([reply([toolCall("wait", {})]), complete()]);
      const session = runAgentSession(
        { languageModel: model },
        {
          tools: {
            wait: {
              description: "waits",
              inputSchema: z.object({}),
              execute: (_input: unknown, { abortSignal }: { abortSignal?: AbortSignal }) => {
                toolSignal = abortSignal;
                return new Promise(() => {}); // never settles on its own
              },
            },
          },
          logger: quiet,
        },
      );
      await sleep(30);
      await session.stop();
      const result = await session;
      assert.strictEqual(result.completionReason, "stopped");
      assert.strictEqual(toolSignal?.aborted, true);
      assert.strictEqual(model.doGenerateCalls.length, 1);
    });

    it("after the loop has exited: resolves immediately, reason unchanged", async () => {
      const session = runAgentSession(
        { languageModel: scripted([complete()]) },
        { tools: {}, logger: quiet },
      );
      const result = await session;
      const st = await Promise.race([
        session.stop().then(() => "resolved"),
        sleep(200).then(() => "hung"),
      ]);
      assert.strictEqual(st, "resolved");
      assert.strictEqual(result.completionReason, "task_complete");
    });

    it("caller abortSignal behaves like stop()", async () => {
      const ac = new AbortController();
      const session = runAgentSession(
        { languageModel: scripted([hang()]) },
        { tools: {}, logger: quiet, abortSignal: ac.signal },
      );
      setTimeout(() => ac.abort(), 20);
      const result = await session;
      assert.strictEqual(result.completionReason, "stopped");
    });
  });

  describe("error handling", () => {
    it("retries transient errors with backoff, then succeeds", async () => {
      const model = scripted([
        async () => {
          throw apiError(503);
        },
        async () => {
          throw apiError(429, "rate limited", { responseHeaders: { "retry-after-ms": "5" } });
        },
        async () => {
          throw new TypeError("fetch failed");
        },
        complete(),
      ]);
      const errors: ErrorInfo[] = [];
      const t0 = Date.now();
      const result = await runAgentSession(
        { languageModel: model },
        {
          tools: {},
          llmRetryBaseDelayMs: 2,
          llmMaxRetries: 3,
          logger: quiet,
          callbacks: { onError: (_id, e) => void errors.push(e) },
        },
      );
      assert.strictEqual(result.completionReason, "task_complete");
      assert.deepStrictEqual(
        errors.map((e) => [e.errorKind, e.attempt, e.willRetry]),
        [
          ["server", 1, true],
          ["rate_limit", 2, true],
          ["network", 3, true],
        ],
      );
      assert.ok(Date.now() - t0 < 1000);
      assert.strictEqual(result.totalTurns, 1);
      assert.deepStrictEqual(
        result.messages.map((m) => m.role),
        ["user", "assistant", "tool", "user"],
      );
    });

    it("ends with error when transient retries are exhausted", async () => {
      const model = scripted([
        async () => {
          throw apiError(500);
        },
      ]);
      const result = await runAgentSession(
        { languageModel: model },
        { tools: {}, llmRetryBaseDelayMs: 1, llmMaxRetries: 2, logger: quiet },
      );
      assert.strictEqual(result.completionReason, "error");
      assert.strictEqual(model.doGenerateCalls.length, 3);
      assert.ok(APICallError.isInstance(result.error));
    });

    it("non-retryable errors end the session immediately with reason error", async () => {
      for (const status of [400, 401, 403]) {
        const model = scripted([
          async () => {
            throw apiError(status, "bad");
          },
        ]);
        const completeReasons: string[] = [];
        const result = await runAgentSession(
          { languageModel: model },
          {
            tools: {},
            llmRetryBaseDelayMs: 1,
            logger: quiet,
            callbacks: { onComplete: (_id, info) => void completeReasons.push(info.completionReason) },
          },
        );
        assert.strictEqual(result.completionReason, "error", `status ${status}`);
        assert.strictEqual(model.doGenerateCalls.length, 1);
        assert.strictEqual((result.error as APICallError).statusCode, status);
        assert.deepStrictEqual(completeReasons, ["error"]);
        // error text is NOT injected into the conversation
        assert.deepStrictEqual(result.messages.map((m) => m.role), ["user"]);
      }
    });

    it("classifies errors", () => {
      assert.strictEqual(classifyLLMError(apiError(429)).kind, "rate_limit");
      assert.strictEqual(classifyLLMError(apiError(502)).kind, "server");
      assert.strictEqual(classifyLLMError(apiError(408)).retryable, true);
      assert.strictEqual(classifyLLMError(apiError(401)).kind, "auth");
      assert.strictEqual(classifyLLMError(apiError(422)).kind, "invalid_request");
      assert.strictEqual(
        classifyLLMError(apiError(400, "This model's maximum context length is 8192 tokens")).kind,
        "context_overflow",
      );
      assert.strictEqual(classifyLLMError(apiError(400, "prompt is too long: 210000 tokens > 200000")).kind, "context_overflow");
      assert.strictEqual(classifyLLMError(new TypeError("fetch failed")).kind, "network");
      assert.strictEqual(
        classifyLLMError(Object.assign(new Error("x"), { code: "ECONNRESET" })).kind,
        "network",
      );
      assert.strictEqual(classifyLLMError(new LLMTimeoutError(5)).kind, "timeout");
      assert.strictEqual(classifyLLMError(new Error("boom")).retryable, false);
      assert.strictEqual(
        classifyLLMError(apiError(429, "x", { responseHeaders: { "Retry-After": "2" } })).retryAfterMs,
        2000,
      );
    });

    it("reports tool execution errors via onError and lets the model see them", async () => {
      const model = scripted([reply([toolCall("boom", {})]), complete()]);
      const errors: ErrorInfo[] = [];
      const result = await runAgentSession(
        { languageModel: model },
        {
          tools: {
            boom: {
              description: "fails",
              inputSchema: z.object({}),
              execute: async () => {
                throw new Error("kaboom");
              },
            },
          },
          logger: quiet,
          callbacks: { onError: (_id, e) => void errors.push(e) },
        },
      );
      assert.strictEqual(result.completionReason, "task_complete");
      assert.strictEqual(errors[0].phase, "tool_execution");
      assert.match(promptText(model.doGenerateCalls[1]), /kaboom/);
    });
  });

  describe("resume and turn counting", () => {
    const history: Message[] = [
      { role: "user", content: "start" },
      { role: "assistant", content: "one" },
      { role: "user", content: "more" },
      { role: "assistant", content: "two" },
      { role: "user", content: "and more" },
    ];

    it("derives the turn count from assistant messages", async () => {
      const result = await runAgentSession(
        { languageModel: scripted([complete()]) },
        { tools: {}, messages: history, logger: quiet },
      );
      assert.strictEqual(result.totalTurns, 3);
      assert.strictEqual(result.turnsThisRun, 1);
    });

    it("uses an explicit turnCount when provided", async () => {
      const turns: number[] = [];
      const result = await runAgentSession(
        { languageModel: scripted([complete()]) },
        {
          tools: {},
          messages: history,
          turnCount: 40,
          logger: quiet,
          callbacks: { onTurnStart: (_id, t) => void turns.push(t) },
        },
      );
      assert.deepStrictEqual(turns, [41]);
      assert.strictEqual(result.totalTurns, 41);
    });

    it("maxTurns is a per-run budget: a long resumed history does not exit immediately", async () => {
      const model = scripted([text("a"), text("b"), text("c")]);
      const result = await runAgentSession(
        { languageModel: model },
        { tools: {}, messages: history, turnCount: 500, maxTurns: 3, logger: quiet },
      );
      assert.strictEqual(result.completionReason, "max_turns");
      assert.strictEqual(result.turnsThisRun, 3);
      assert.strictEqual(result.totalTurns, 503);
    });

    it("maxTotalTurns caps the lifetime turn count", async () => {
      const model = scripted([text("a")]);
      const result = await runAgentSession(
        { languageModel: model },
        { tools: {}, messages: history, turnCount: 10, maxTotalTurns: 11, logger: quiet },
      );
      assert.strictEqual(result.completionReason, "max_turns");
      assert.strictEqual(result.turnsThisRun, 1);
    });

    it("adds a continuation when the resumed history ends on an assistant message", async () => {
      const model = scripted([complete()]);
      await runAgentSession(
        { languageModel: model },
        { tools: {}, messages: history.slice(0, 4), logger: quiet },
      );
      const prompt = model.doGenerateCalls[0].prompt;
      assert.strictEqual(prompt[prompt.length - 1].role, "user");
    });
  });

  describe("usage reporting", () => {
    it("sums usage over turns and reports each call via onUsage", async () => {
      const model = scripted([
        reply([toolCall("add", { a: 1, b: 1 })], usage(100, 20, 40, 5)),
        complete("ok", undefined, usage(150, 10, 100, 0)),
      ]);
      const infos: UsageInfo[] = [];
      const result = await runAgentSession(
        { languageModel: model },
        {
          tools: { add: addTool() },
          logger: quiet,
          callbacks: { onUsage: (_id, info) => void infos.push(info) },
        },
      );
      assert.deepStrictEqual(result.usage, {
        inputTokens: 250,
        outputTokens: 30,
        totalTokens: 280,
        cachedInputTokens: 140,
        cacheWriteInputTokens: 0,
        reasoningTokens: 5,
        llmCalls: 2,
        turns: 2,
        summarizations: 0,
      });
      assert.deepStrictEqual(infos.map((i) => [i.source, i.turn, i.totals.inputTokens]), [
        ["turn", 1, 100],
        ["turn", 2, 250],
      ]);
    });

    it("onUsage can enforce a budget by calling stop()", async () => {
      const model = scripted([reply([toolCall("add", { a: 1, b: 1 })], usage(1000, 10))]);
      const session = runAgentSession(
        { languageModel: model },
        {
          tools: { add: addTool() },
          logger: quiet,
          callbacks: {
            onUsage: (_id, info) => {
              if (info.totals.inputTokens >= 2000) void session.stop();
            },
          },
        },
      );
      const result = await session;
      assert.strictEqual(result.completionReason, "stopped");
      assert.strictEqual(result.usage.turns, 2);
    });
  });

  describe("summarization", () => {
    it("triggers from reported inputTokens, keeps last N turns, doesn't end on assistant", async () => {
      const main = scripted([
        reply([toolCall("add", { a: 1, b: 1 })], usage(50)),
        reply([toolCall("add", { a: 2, b: 2 })], usage(60)),
        reply([toolCall("add", { a: 3, b: 3 })], usage(5000)), // big prompt reported
        complete(),
      ]);
      const summarizer = scripted([text("SUMMARY-OF-OLD", usage(30, 7))]);
      const infos: UsageInfo[] = [];
      let summarizedInput: Message[] = [];
      const result = await runAgentSession(
        { languageModel: main, summaryLanguageModel: summarizer },
        {
          tools: { add: addTool() },
          tokenLimit: 1000, // messages themselves are tiny: only usage can trigger this
          keepRecentTurns: 1,
          logger: quiet,
          callbacks: {
            onUsage: (_id, info) => void infos.push(info),
            onBeforeSummarize: (_id, msgs) => {
              summarizedInput = msgs;
              return msgs;
            },
          },
        },
      );
      assert.strictEqual(result.completionReason, "task_complete");
      assert.strictEqual(summarizer.doGenerateCalls.length, 1);
      assert.strictEqual(result.usage.summarizations, 1);
      assert.strictEqual(result.usage.llmCalls, 5);
      assert.ok(infos.some((i) => i.source === "summarization" && i.usage.outputTokens === 7));
      // older part = initial user + first two turns
      assert.deepStrictEqual(summarizedInput.map((m) => m.role), ["user", "assistant", "tool", "assistant", "tool"]);
      // the 4th main call: summary (user), then the last turn verbatim (assistant + tool)
      const prompt = main.doGenerateCalls[3].prompt.filter((m) => m.role !== "system");
      assert.deepStrictEqual(prompt.map((m) => m.role), ["user", "assistant", "tool"]);
      assert.match(JSON.stringify(prompt[0]), /SUMMARY-OF-OLD/);
      assert.match(JSON.stringify(prompt[1]), /"a":3/);
      // summarization prompt contained the old tool results
      assert.match(promptText(summarizer.doGenerateCalls[0]), /tool result add/);
    });

    it("does not trigger when reported usage is under the limit", async () => {
      const main = scripted([reply([toolCall("add", { a: 1, b: 1 })], usage(10)), complete()]);
      const summarizer = scripted([text("S")]);
      const result = await runAgentSession(
        { languageModel: main, summaryLanguageModel: summarizer },
        { tools: { add: addTool() }, tokenLimit: 1000, logger: quiet },
      );
      assert.strictEqual(summarizer.doGenerateCalls.length, 0);
      assert.strictEqual(result.usage.summarizations, 0);
    });

    it("falls back to an estimate (incl. system prompt + tool schemas) without usage", async () => {
      const noUsage = { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: undefined, text: undefined, reasoning: undefined } };
      const main = scripted([text("hi", noUsage as any), complete("ok", undefined, noUsage as any)]);
      const summarizer = scripted([text("S")]);
      const result = await runAgentSession(
        { languageModel: main, summaryLanguageModel: summarizer },
        {
          tools: {},
          systemPrompt: "x".repeat(8000), // ~2000 tokens on its own
          messages: [
            { role: "user", content: "a" },
            { role: "assistant", content: "b" },
            { role: "user", content: "c" },
          ],
          tokenLimit: 1500,
          keepRecentTurns: 0,
          logger: quiet,
        },
      );
      assert.ok(result.usage.summarizations >= 1);
    });

    it("chunks large histories for the summarizer", async () => {
      const big = (n: number): Message[] => [
        { role: "user", content: `question ${n} ` + "q".repeat(3000) },
        { role: "assistant", content: `answer ${n} ` + "a".repeat(3000) },
      ];
      const history: Message[] = [...big(1), ...big(2), ...big(3), ...big(4), { role: "user", content: "go" }];
      const summarizer = scripted([text("S1"), text("S2"), text("S3"), text("S4"), text("S5")]);
      const main = scripted([complete()]);
      const result = await runAgentSession(
        { languageModel: main, summaryLanguageModel: summarizer },
        {
          tools: {},
          messages: history,
          tokenLimit: 2000,
          summaryChunkTokens: 1000, // ~4000 chars per chunk
          keepRecentTurns: 0,
          logger: quiet,
        },
      );
      assert.ok(summarizer.doGenerateCalls.length >= 3, `got ${summarizer.doGenerateCalls.length} chunks`);
      // later chunks build on the previous summary
      assert.match(promptText(summarizer.doGenerateCalls[1]), /S1/);
      assert.strictEqual(result.completionReason, "task_complete");
      const first = main.doGenerateCalls[0].prompt.filter((m) => m.role !== "system");
      assert.match(JSON.stringify(first[0]), new RegExp(SUMMARY_PREFIX.slice(0, 20)));
    });

    it("appends a continuation if onAfterSummarize leaves the history ending on assistant", async () => {
      const main = scripted([complete()]);
      const summarizer = scripted([text("S")]);
      await runAgentSession(
        { languageModel: main, summaryLanguageModel: summarizer },
        {
          tools: {},
          messages: [
            { role: "user", content: "x".repeat(10000) },
            { role: "assistant", content: "y" },
            { role: "user", content: "z" },
          ],
          tokenLimit: 1000,
          keepRecentTurns: 0,
          logger: quiet,
          callbacks: {
            onAfterSummarize: (_id, msgs) => [...msgs, { role: "assistant", content: "ack" }],
          },
        },
      );
      const prompt = main.doGenerateCalls[0].prompt;
      assert.strictEqual(prompt[prompt.length - 1].role, "user");
    });

    it("compacts and retries once on a context-overflow error", async () => {
      const main = scripted([
        async () => {
          throw apiError(400, "This model's maximum context length is 8192 tokens.");
        },
        complete(),
      ]);
      const summarizer = scripted([text("S")]);
      const result = await runAgentSession(
        { languageModel: main, summaryLanguageModel: summarizer },
        {
          tools: {},
          messages: [
            { role: "user", content: "old" },
            { role: "assistant", content: "old answer" },
            { role: "user", content: "new" },
          ],
          keepRecentTurns: 0,
          logger: quiet,
        },
      );
      assert.strictEqual(result.completionReason, "task_complete");
      assert.strictEqual(summarizer.doGenerateCalls.length, 1);
      assert.strictEqual(main.doGenerateCalls.length, 2);
    });

    it("ends with error if context overflow persists after compaction", async () => {
      const main = scripted([
        async () => {
          throw apiError(400, "prompt is too long");
        },
      ]);
      const result = await runAgentSession(
        { languageModel: main, summaryLanguageModel: scripted([text("S")]) },
        {
          tools: {},
          messages: [
            { role: "user", content: "old" },
            { role: "assistant", content: "old answer" },
            { role: "user", content: "new" },
          ],
          keepRecentTurns: 0,
          logger: quiet,
        },
      );
      assert.strictEqual(result.completionReason, "error");
      assert.strictEqual(main.doGenerateCalls.length, 2);
    });

    it("splitForCompaction keeps tool calls with their results", () => {
      const msgs: Message[] = [
        { role: "user", content: "u" },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "1", toolName: "t", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "1", toolName: "t", output: { type: "text", value: "r" } }] },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "2", toolName: "t", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "2", toolName: "t", output: { type: "text", value: "r" } }] },
        { role: "user", content: "injected" },
      ];
      const split = splitForCompaction(msgs, 1)!;
      assert.deepStrictEqual(split.recent.map((m) => m.role), ["assistant", "tool", "user"]);
      assert.deepStrictEqual(split.older.map((m) => m.role), ["user", "assistant", "tool"]);
      // keep more turns than exist: fall back to fewer
      assert.ok(splitForCompaction(msgs, 5)!.older.length > 0);
      assert.strictEqual(splitForCompaction([{ role: "user", content: "only" }], 2), undefined);
      assert.strictEqual(chunkMessages(msgs, 1000).length, 1);
    });
  });

  describe("inject()", () => {
    it("delivers a queued message at the start of the next turn", async () => {
      let session: ReturnType<typeof runAgentSession>;
      const model = scripted([
        async () => {
          session.inject("message from teammate");
          return reply([toolCall("add", { a: 1, b: 2 })]);
        },
        complete(),
      ]);
      session = runAgentSession({ languageModel: model }, { tools: { add: addTool() }, logger: quiet });
      const result = await session;
      assert.doesNotMatch(promptText(model.doGenerateCalls[0]), /teammate/);
      const second = model.doGenerateCalls[1].prompt;
      assert.strictEqual(second[second.length - 1].role, "user");
      assert.match(JSON.stringify(second[second.length - 1]), /message from teammate/);
      assert.deepStrictEqual(result.undeliveredMessages, []);
      assert.strictEqual(session.inject("too late"), false);
    });

    it("returns undelivered messages when the session ends first", async () => {
      let session: ReturnType<typeof runAgentSession>;
      const model = scripted([
        async () => {
          session.inject({ role: "user", content: "late news" });
          return complete();
        },
      ]);
      session = runAgentSession({ languageModel: model }, { tools: {}, logger: quiet });
      const result = await session;
      assert.deepStrictEqual(result.undeliveredMessages, [{ role: "user", content: "late news" }]);
    });

    // Regression (0.5.1): inject() used to return true while onComplete ran, after the inbox
    // had already been drained into undeliveredMessages, silently dropping the message.
    it("refuses messages injected while onComplete runs instead of dropping them", async () => {
      let session: ReturnType<typeof runAgentSession>;
      let injectedDuringComplete: boolean | undefined;
      let doneDuringComplete: boolean | undefined;
      session = runAgentSession(
        { languageModel: scripted([complete()]) },
        {
          tools: {},
          logger: quiet,
          callbacks: {
            onComplete: async () => {
              doneDuringComplete = session.done;
              injectedDuringComplete = session.inject("too late");
            },
          },
        },
      );
      const result = await session;
      assert.strictEqual(doneDuringComplete, false);
      assert.strictEqual(injectedDuringComplete, false);
      assert.deepStrictEqual(result.undeliveredMessages, []);
    });

    it("an injected message replaces the idle nudge", async () => {
      let session: ReturnType<typeof runAgentSession>;
      const model = scripted([
        async () => {
          session.inject("new info");
          return text("ok");
        },
        complete(),
      ]);
      session = runAgentSession({ languageModel: model }, { tools: {}, logger: quiet });
      await session;
      const prompt = model.doGenerateCalls[1].prompt;
      assert.match(JSON.stringify(prompt[prompt.length - 1]), /new info/);
      assert.doesNotMatch(promptText(model.doGenerateCalls[1]), /Please continue/);
    });
  });

  describe("toolTimeout", () => {
    it("times out a hung tool, reports it, and the session continues", async () => {
      let cooperativeAborted = false;
      const model = scripted([
        reply([toolCall("hung", {}), toolCall("cooperative", {})]),
        complete(),
      ]);
      const errors: ErrorInfo[] = [];
      const t0 = Date.now();
      const result = await runAgentSession(
        { languageModel: model },
        {
          tools: {
            hung: {
              description: "never returns",
              inputSchema: z.object({}),
              execute: () => new Promise(() => {}),
            },
            cooperative: {
              description: "honors the signal",
              inputSchema: z.object({}),
              execute: (_i: unknown, { abortSignal }: { abortSignal?: AbortSignal }) =>
                new Promise((_res, rej) =>
                  abortSignal?.addEventListener("abort", () => {
                    cooperativeAborted = true;
                    rej(abortSignal.reason);
                  }),
                ),
            },
          },
          toolTimeout: 50,
          logger: quiet,
          callbacks: { onError: (_id, e) => void errors.push(e) },
        },
      );
      assert.ok(Date.now() - t0 < 1000);
      assert.strictEqual(result.completionReason, "task_complete");
      assert.ok(cooperativeAborted);
      const toolErrors = errors.filter((e) => e.phase === "tool_execution");
      assert.strictEqual(toolErrors.length, 2);
      assert.ok(toolErrors.every((e) => e.error instanceof ToolTimeoutError));
      assert.match(promptText(model.doGenerateCalls[1]), /timed out after 50ms/);
    });

    // Regression: the timeout timer must keep the process alive. In-process tests can't catch
    // this (other tests hold the event loop open), so run a fixture in a fresh child process.
    it("timeout timers keep the process alive when nothing else does", () => {
      const fixture = fileURLToPath(new URL("../fixtures/hung-tool-timeout.ts", import.meta.url));
      const out = execFileSync(process.execPath, ["--import", "tsx", fixture], {
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.match(out, /RESULT:task_complete/);
    });
  });

  describe("prompt caching", () => {
    it("marks the system prompt and last message with anthropic cacheControl", async () => {
      const model = scripted([reply([toolCall("add", { a: 1, b: 1 })]), complete()]);
      const result = await runAgentSession(
        { languageModel: model },
        { tools: { add: addTool() }, promptCaching: true, logger: quiet },
      );
      for (const call of model.doGenerateCalls) {
        const p = call.prompt;
        assert.deepStrictEqual(p[0].role, "system");
        assert.deepStrictEqual((p[0] as any).providerOptions?.anthropic?.cacheControl, { type: "ephemeral" });
        assert.ok(JSON.stringify(p[p.length - 1]).includes("ephemeral"));
        // only one message besides system is marked
        assert.strictEqual(p.filter((m) => JSON.stringify(m).includes("ephemeral")).length, 2);
      }
      // stored history is not polluted with cache markers
      assert.ok(!JSON.stringify(result.messages).includes("ephemeral"));
    });

    it("is off by default", async () => {
      const model = scripted([complete()]);
      await runAgentSession({ languageModel: model }, { tools: {}, logger: quiet });
      assert.ok(!promptText(model.doGenerateCalls[0]).includes("ephemeral"));
    });
  });

  describe("concurrency", () => {
    it("two concurrent sessions do not interfere", async () => {
      const toolA: string[] = [];
      const toolB: string[] = [];
      const mkTool = (log: string[]) => ({
        description: "record",
        inputSchema: z.object({ v: z.string() }),
        execute: async ({ v }: { v: string }) => {
          await sleep(20);
          log.push(v);
          return v;
        },
      });
      const modelA = scripted([
        reply([toolCall("rec", { v: "a1" })], usage(100)),
        reply([toolCall("rec", { v: "a2" })], usage(100)),
        complete("A", "A", usage(100)),
      ]);
      const modelB = scripted([reply([toolCall("rec", { v: "b1" })], usage(7)), hang()]);
      const a = runAgentSession({ languageModel: modelA }, { sessionId: "A", tools: { rec: mkTool(toolA) }, logger: quiet });
      const b = runAgentSession({ languageModel: modelB }, { sessionId: "B", tools: { rec: mkTool(toolB) }, logger: quiet });
      b.inject("only for B");
      await sleep(60);
      await b.stop();
      const [ra, rb] = await Promise.all([a, b]);
      assert.strictEqual(ra.completionReason, "task_complete");
      assert.strictEqual(rb.completionReason, "stopped");
      assert.deepStrictEqual(toolA, ["a1", "a2"]);
      assert.deepStrictEqual(toolB, ["b1"]);
      assert.strictEqual(ra.usage.inputTokens, 300);
      assert.strictEqual(rb.usage.inputTokens, 7);
      assert.ok(!JSON.stringify(ra.messages).includes("only for B"));
      assert.ok(modelA.doGenerateCalls.every((c) => !c.abortSignal?.aborted));
    });
  });
});
