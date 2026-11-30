// Built-in tools and tool wrapping (abort + per-call timeout)

import type { Tool } from "ai";
import { z } from "zod";
import { ToolTimeoutError, raceAbort, timeoutSignal } from "./errors.js";

/**
 * Create the built-in task_complete tool
 */
export function createTaskCompleteTool(): Tool {
  return {
    description:
      "Mark the current task as complete. Call this when you have finished all work and deliverables. Provide a summary of what was accomplished.",
    inputSchema: z.object({
      summary: z.string().describe("Summary of what was accomplished and delivered"),
      result: z.any().optional().describe("Optional structured result data"),
    }),
    execute: async (args: { summary: string; result?: any }) => {
      // Return a special signal that will be caught by the session runner
      return {
        __task_complete__: true,
        summary: args.summary,
        result: args.result,
      };
    },
  };
}

function isAsyncIterable(value: any): value is AsyncIterable<unknown> {
  return value != null && typeof value[Symbol.asyncIterator] === "function";
}

/**
 * Wrap a tool's execute so that:
 * - it receives an abortSignal combining the SDK-forwarded session signal with a
 *   per-call `toolTimeout` signal, and
 * - a tool that ignores the signal still settles (rejects) on abort/timeout, so a
 *   stopped session or a hung tool cannot block the loop. The rejection becomes a
 *   tool error that the model sees.
 * Tools without execute (client-side tools) and streaming tools (async iterable
 * results) are passed through; streaming tools still receive the combined signal.
 */
export function wrapTool(name: string, tool: Tool, toolTimeout: number | undefined): Tool {
  const execute = (tool as any).execute;
  if (typeof execute !== "function") return tool;
  const wrapped = (input: unknown, options: any) => {
    const { signal, dispose } = timeoutSignal(
      options?.abortSignal,
      toolTimeout,
      () => new ToolTimeoutError(name, toolTimeout!),
    );
    let result: any;
    try {
      result = execute(input, { ...options, abortSignal: signal });
    } catch (e) {
      dispose();
      throw e;
    }
    if (isAsyncIterable(result)) {
      // streaming tool: pass the stream through, clear the timer when it finishes
      return (async function* () {
        try {
          yield* result;
        } finally {
          dispose();
        }
      })();
    }
    return raceAbort(Promise.resolve(result), signal).finally(dispose);
  };
  return { ...tool, execute: wrapped } as Tool;
}

export function buildTools(
  userTools: Record<string, Tool>,
  toolTimeout: number | undefined,
): Record<string, Tool> {
  const tools: Record<string, Tool> = {};
  for (const [name, tool] of Object.entries(userTools)) {
    tools[name] = wrapTool(name, tool, toolTimeout);
  }
  tools.task_complete = createTaskCompleteTool();
  return tools;
}
