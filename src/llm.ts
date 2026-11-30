// LLM call plumbing: settings, per-request timeout, retries with backoff.
// Kept separate from the loop so a streaming (streamText) variant can reuse the
// same timeout middleware (add wrapStream) and retry/classification logic.

import { generateText, wrapLanguageModel } from "ai";
import type { LanguageModelMiddleware, ModelMessage, SystemModelMessage, Tool } from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import {
  LLMTimeoutError,
  SessionStoppedError,
  abortableSleep,
  classifyLLMError,
  computeBackoffDelay,
  raceAbort,
  timeoutSignal,
  type LLMErrorClassification,
} from "./errors.js";
import type { ErrorInfo, LanguageModelSettings, Logger } from "./types.js";

/**
 * Wrap a model so that every individual request (doGenerate) gets its own timeout.
 * The timeout covers only the model request, not tool execution. The request is
 * aborted via its AbortSignal and also raced, so a provider that ignores the
 * signal cannot keep the turn alive (and its tool calls never execute).
 */
export function withRequestTimeout(
  model: LanguageModelV4,
  timeoutMs: number | undefined,
): LanguageModelV4 {
  if (!timeoutMs) return model;
  const middleware: LanguageModelMiddleware = {
    wrapGenerate: async ({ params, model: inner }) => {
      const { signal, dispose } = timeoutSignal(
        params.abortSignal,
        timeoutMs,
        () => new LLMTimeoutError(timeoutMs),
      );
      try {
        return await raceAbort(inner.doGenerate({ ...params, abortSignal: signal }), signal);
      } finally {
        dispose();
      }
    },
  };
  return wrapLanguageModel({ model, middleware });
}

/** Strip legacy request-level keys that used to be (ineffectively) accepted in settings. */
export function sanitizeSettings(
  settings: LanguageModelSettings | undefined,
  logger: Logger,
  label: string,
): LanguageModelSettings {
  if (!settings) return {};
  const { maxRetries, timeout, abortSignal, ...rest } = settings as any;
  if (maxRetries !== undefined || timeout !== undefined || abortSignal !== undefined) {
    logger.error(
      `${label}: maxRetries/timeout/abortSignal are not supported in model settings and are ignored; ` +
        `use AgentSessionConfig.llmMaxRetries / llmTimeout / abortSignal instead.`,
    );
  }
  return rest;
}

export interface RetryOptions {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export class LLMCallError extends Error {
  constructor(
    public readonly original: unknown,
    public readonly classification: LLMErrorClassification,
  ) {
    super((original as any)?.message ?? String(original));
    this.name = "LLMCallError";
  }
}

export interface GenerateArgs {
  model: LanguageModelV4;
  settings: LanguageModelSettings;
  instructions?: string | SystemModelMessage;
  messages?: ModelMessage[];
  prompt?: string;
  tools?: Record<string, Tool>;
  signal: AbortSignal;
  retry: RetryOptions;
  phase: ErrorInfo["phase"];
  turn: number;
  logger: Logger;
  onError?: (info: ErrorInfo) => void | Promise<void>;
}

/**
 * generateText with our own retry policy (the SDK's retries are disabled).
 * Throws SessionStoppedError if the session signal aborts, or LLMCallError
 * (with classification) for a non-retryable error or when retries are exhausted.
 */
export async function generateWithRetry(args: GenerateArgs) {
  const { signal, retry } = args;
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) throw new SessionStoppedError();
    try {
      const common = {
        ...args.settings,
        model: args.model,
        instructions: args.instructions,
        tools: args.tools,
        maxRetries: 0,
        abortSignal: signal,
      };
      return args.messages
        ? await generateText({ ...common, messages: args.messages })
        : await generateText({ ...common, prompt: args.prompt ?? "" });
    } catch (error: any) {
      if (signal.aborted) throw new SessionStoppedError();
      const classification = classifyLLMError(error);
      const willRetry = classification.retryable && attempt < retry.maxRetries;
      args.logger.error(
        `LLM call failed (${args.phase}, turn ${args.turn}, attempt ${attempt + 1}, ${classification.kind}${
          classification.statusCode ? ` ${classification.statusCode}` : ""
        }): ${error?.message}${willRetry ? " - retrying" : ""}`,
      );
      if (args.onError) {
        await args.onError({
          error: error instanceof Error ? error : new Error(String(error)),
          turn: args.turn,
          phase: args.phase,
          errorKind: classification.kind,
          retryable: classification.retryable,
          attempt: attempt + 1,
          willRetry,
        });
      }
      if (!willRetry) throw new LLMCallError(error, classification);
      const delay = computeBackoffDelay(
        attempt,
        retry.baseDelayMs,
        retry.maxDelayMs,
        classification.retryAfterMs,
      );
      args.logger.trace(`Backing off ${delay}ms before retry`);
      await abortableSleep(delay, signal);
    }
  }
}
