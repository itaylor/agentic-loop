// Run in a child process by agent-session.mock.test.ts ("timeout timers keep the process
// alive"). Nothing here holds the event loop open except the library's own toolTimeout
// timer, so if that timer were unref'd Node would exit with the session still pending.
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { runAgentSession } from "../../src/agent-session.js";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
let call = 0;
const model = new MockLanguageModelV4({
  doGenerate: async () => {
    call++;
    const [toolName, input] = call === 1 ? ["hang", {}] : ["task_complete", { summary: "done" }];
    return {
      content: [{ type: "tool-call", toolCallId: String(call), toolName, input: JSON.stringify(input) }],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage,
      warnings: [],
    } as any;
  },
});

const quiet = { error: () => {}, info: () => {}, trace: () => {} };
const result = await runAgentSession(
  { languageModel: model },
  {
    initialMessage: "go",
    maxTurns: 4,
    toolTimeout: 100,
    logger: quiet,
    tools: {
      hang: { description: "never returns", inputSchema: z.object({}), execute: () => new Promise(() => {}) },
    },
  },
);
console.log(`RESULT:${result.completionReason}`);
