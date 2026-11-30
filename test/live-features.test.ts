// Live-LLM tests for the 0.5.0 features: usage reporting, stop(), llmTimeout,
// toolTimeout, inject(), usage-triggered summarization and concurrent sessions.
// Uses the model from getTestModelConfig() (see test-helpers.ts for env vars).
//
// Where the outcome depends on the model choosing to call a tool, the assertion
// is written so a model that ignores instructions produces a clear message.

import { describe, it } from "node:test";
import assert from "node:assert";
import { z } from "zod";
import { runAgentSession } from "../src/agent-session.js";
import { LLMTimeoutError, ToolTimeoutError } from "../src/errors.js";
import type { ErrorInfo, UsageInfo } from "../src/types.js";
import { createTestFileLogger, getTestModelConfig } from "./test-helpers.js";

const MODEL = getTestModelConfig();

describe(`Live feature tests (${MODEL.label})`, () => {
  it("reports usage totals and per-call onUsage", async () => {
    const { logger } = createTestFileLogger("live-usage");
    const infos: UsageInfo[] = [];
    const result = await runAgentSession(MODEL, {
      initialMessage: "What is 3+4? Call task_complete with the answer.",
      tools: {},
      maxTurns: 4,
      logger,
      callbacks: { onUsage: (_id, info) => void infos.push(info) },
    });
    assert.strictEqual(result.completionReason, "task_complete");
    assert.ok(result.usage.llmCalls >= 1);
    assert.strictEqual(result.usage.turns, result.turnsThisRun);
    assert.ok(result.usage.inputTokens > 0, "provider should report input tokens");
    assert.ok(result.usage.outputTokens > 0, "provider should report output tokens");
    assert.strictEqual(infos.length, result.usage.llmCalls);
    assert.strictEqual(infos.at(-1)!.totals.inputTokens, result.usage.inputTokens);
  });

  it("stop() aborts an in-flight LLM call promptly", async () => {
    const { logger } = createTestFileLogger("live-stop");
    const session = runAgentSession(MODEL, {
      initialMessage:
        "Write a very long, detailed 3000-word story about a lighthouse keeper. Do not call any tools.",
      tools: {},
      maxTurns: 3,
      logger,
    });
    await new Promise((r) => setTimeout(r, 1000));
    const t0 = Date.now();
    await session.stop();
    const stopMs = Date.now() - t0;
    const result = await session;
    assert.strictEqual(result.completionReason, "stopped");
    assert.ok(stopMs < 2000, `stop() took ${stopMs}ms`);
    // stop() after exit resolves immediately
    await session.stop();
  });

  it("llmTimeout aborts a slow request and ends with a timeout error", async () => {
    const { logger } = createTestFileLogger("live-llm-timeout");
    const errors: ErrorInfo[] = [];
    const t0 = Date.now();
    const result = await runAgentSession(MODEL, {
      initialMessage: "Write a 2000-word essay about the history of bridges.",
      tools: {},
      llmTimeout: 300,
      llmMaxRetries: 1,
      llmRetryBaseDelayMs: 50,
      maxTurns: 2,
      logger,
      callbacks: { onError: (_id, e) => void errors.push(e) },
    });
    assert.strictEqual(result.completionReason, "error");
    assert.ok(result.error instanceof LLMTimeoutError, `got ${result.error?.name}`);
    assert.deepStrictEqual(
      errors.map((e) => [e.errorKind, e.willRetry]),
      [
        ["timeout", true],
        ["timeout", false],
      ],
    );
    assert.ok(Date.now() - t0 < 5000);
  });

  it("toolTimeout fails a hung tool and the agent carries on", async () => {
    const { logger } = createTestFileLogger("live-tool-timeout");
    const errors: ErrorInfo[] = [];
    let toolCalled = false;
    const result = await runAgentSession(MODEL, {
      initialMessage:
        "Call the fetch_weather tool for Paris exactly once. If it fails, do not retry it; " +
        "call task_complete with a summary saying the weather lookup failed.",
      tools: {
        fetch_weather: {
          description: "Get the current weather for a city",
          inputSchema: z.object({ city: z.string() }),
          execute: () => {
            toolCalled = true;
            return new Promise(() => {}); // hangs forever
          },
        },
      },
      toolTimeout: 500,
      maxTurns: 5,
      logger,
      callbacks: { onError: (_id, e) => void errors.push(e) },
    });
    assert.ok(toolCalled, "model did not call fetch_weather (model nondeterminism)");
    const toolErrors = errors.filter((e) => e.phase === "tool_execution");
    assert.ok(toolErrors.length >= 1);
    assert.ok(toolErrors[0].error instanceof ToolTimeoutError);
    assert.ok(
      ["task_complete", "max_turns"].includes(result.completionReason),
      `got ${result.completionReason}`,
    );
  });

  it("inject() delivers a message to a running session", async () => {
    const { logger } = createTestFileLogger("live-inject");
    let session: ReturnType<typeof runAgentSession>;
    session = runAgentSession(MODEL, {
      initialMessage:
        "Call the check_inbox tool once. A teammate will then send you a secret code word in a " +
        "follow-up message. When you have the code word, call task_complete with the code word " +
        "as the summary.",
      tools: {
        check_inbox: {
          description: "Check whether a teammate has sent a message",
          inputSchema: z.object({}),
          execute: async () => {
            session.inject("Teammate here: the secret code word is PINEAPPLE.");
            return { status: "A message is on its way." };
          },
        },
      },
      maxTurns: 6,
      logger,
    });
    const result = await session;
    const delivered = result.messages.some(
      (m) => m.role === "user" && JSON.stringify(m.content).includes("PINEAPPLE"),
    );
    assert.ok(delivered, "injected message should be in the history");
    assert.strictEqual(result.completionReason, "task_complete");
    assert.match(
      `${result.finalOutput} ${JSON.stringify(result.taskResult ?? "")}`,
      /PINEAPPLE/i,
      "model did not echo the code word (model nondeterminism)",
    );
  });

  it("summarizes from reported usage and keeps the recent turns verbatim", async () => {
    const { logger } = createTestFileLogger("live-summarize-usage");
    let olderCount = 0;
    let afterRoles: string[] = [];
    const result = await runAgentSession(MODEL, {
      initialMessage:
        "Call read_page for pages 1, 2 and 3, one call per turn, in order. After reading page 3, " +
        "call task_complete with a one-sentence summary.",
      tools: {
        read_page: {
          description: "Read a page of a document",
          inputSchema: z.object({ page: z.number() }),
          execute: async ({ page }: { page: number }) => ({
            page,
            text: `Page ${page}: ` + "The quick brown fox jumps over the lazy dog. ".repeat(40),
          }),
        },
      },
      tokenLimit: 1200,
      keepRecentTurns: 1,
      maxTurns: 8,
      logger,
      callbacks: {
        onBeforeSummarize: (_id, msgs) => {
          olderCount = msgs.length;
          return msgs;
        },
        onAfterSummarize: (_id, msgs) => {
          afterRoles = msgs.map((m) => m.role);
          return msgs;
        },
      },
    });
    assert.ok(result.usage.summarizations >= 1, "summarization should have run");
    assert.ok(olderCount > 0);
    assert.strictEqual(afterRoles[0], "user", "summary is a user message");
    assert.ok(afterRoles.length > 1, "recent turn(s) kept verbatim after the summary");
    assert.notStrictEqual(result.messages.at(-1)!.role, "assistant");
    assert.ok(
      ["task_complete", "max_turns"].includes(result.completionReason),
      `got ${result.completionReason}`,
    );
  });

  it("runs two sessions concurrently without interference", async () => {
    const { logger } = createTestFileLogger("live-concurrent");
    const [a, b] = await Promise.all([
      runAgentSession(MODEL, {
        sessionId: "A",
        initialMessage: "What is 10+5? Call task_complete with the answer as the result.",
        tools: {},
        maxTurns: 4,
        logger,
      }),
      runAgentSession(MODEL, {
        sessionId: "B",
        initialMessage: "What is 6*7? Call task_complete with the answer as the result.",
        tools: {},
        maxTurns: 4,
        logger,
      }),
    ]);
    assert.strictEqual(a.sessionId, "A");
    assert.strictEqual(b.sessionId, "B");
    assert.strictEqual(a.completionReason, "task_complete");
    assert.strictEqual(b.completionReason, "task_complete");
    assert.match(`${a.finalOutput} ${JSON.stringify(a.taskResult)}`, /15/);
    assert.match(`${b.finalOutput} ${JSON.stringify(b.taskResult)}`, /42/);
  });
});
