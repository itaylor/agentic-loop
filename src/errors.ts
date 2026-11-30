// Error classification, retry backoff and abort helpers

import { APICallError, RetryError } from "ai";
import type { LLMErrorKind } from "./types.js";

/** Thrown internally when the session's AbortSignal fires (stop() / caller abort). */
export class SessionStoppedError extends Error {
  constructor(message = "Session stopped") {
    super(message);
    this.name = "SessionStoppedError";
  }
}

/** Thrown when a single LLM request exceeds `llmTimeout`. */
export class LLMTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`LLM call timed out after ${timeoutMs}ms`);
    this.name = "LLMTimeoutError";
  }
}

/** Thrown (inside the tool call) when a tool exceeds `toolTimeout`. */
export class ToolTimeoutError extends Error {
  constructor(
    public readonly toolName: string,
    public readonly timeoutMs: number,
  ) {
    super(`Tool "${toolName}" timed out after ${timeoutMs}ms`);
    this.name = "ToolTimeoutError";
  }
}

export interface LLMErrorClassification {
  kind: LLMErrorKind;
  retryable: boolean;
  statusCode?: number;
  /** Server-requested delay (Retry-After / retry-after-ms headers) */
  retryAfterMs?: number;
}

const CONTEXT_OVERFLOW_PATTERNS = [
  /context[_ ]length/i,
  /context[_ ]window/i,
  /maximum context/i,
  /prompt is too long/i,
  /input is too long/i,
  /too many (input )?tokens/i,
  /exceeds? (the )?(model'?s? )?(maximum|max|context)/i,
  /reduce the length of the (messages|prompt)/i,
  /input length .* exceeds/i,
];

const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
]);

function errorText(error: any): string {
  const parts = [error?.message, error?.responseBody];
  if (error?.cause?.message) parts.push(error.cause.message);
  return parts.filter((p) => typeof p === "string").join(" ");
}

function isNetworkError(error: any, depth = 0): boolean {
  if (!error || depth > 4) return false;
  if (typeof error.code === "string" && NETWORK_CODES.has(error.code)) return true;
  if (error instanceof TypeError && /fetch failed|network|terminated/i.test(error.message)) {
    return true;
  }
  if (/socket hang up|network error|connection (reset|refused|closed)/i.test(error.message ?? "")) {
    return true;
  }
  return isNetworkError(error.cause, depth + 1);
}

function parseRetryAfter(headers?: Record<string, string>): number | undefined {
  if (!headers) return undefined;
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  const ms = lower["retry-after-ms"];
  if (ms != null && !isNaN(Number(ms))) return Number(ms);
  const s = lower["retry-after"];
  if (s == null) return undefined;
  if (!isNaN(Number(s))) return Number(s) * 1000;
  const date = Date.parse(s);
  return isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

export function isContextOverflowMessage(text: string): boolean {
  return CONTEXT_OVERFLOW_PATTERNS.some((p) => p.test(text));
}

/**
 * Classify an error thrown by generateText into a kind + retryability.
 * Transient: 408, 429, 5xx, network errors, timeouts.
 * Non-retryable: auth (401/403), context overflow, other 4xx, unknown errors.
 */
export function classifyLLMError(error: unknown): LLMErrorClassification {
  let err: any = error;
  // With maxRetries: 0 the SDK should not wrap errors, but unwrap defensively.
  if (RetryError.isInstance(err) && err.lastError) err = err.lastError;

  if (err instanceof LLMTimeoutError) return { kind: "timeout", retryable: true };
  if (err?.name === "TimeoutError") return { kind: "timeout", retryable: true };

  const text = errorText(err);

  if (APICallError.isInstance(err)) {
    const status = err.statusCode;
    const retryAfterMs = parseRetryAfter(err.responseHeaders);
    if (status === 429) return { kind: "rate_limit", retryable: true, statusCode: status, retryAfterMs };
    if (isContextOverflowMessage(text) || status === 413) {
      return { kind: "context_overflow", retryable: false, statusCode: status };
    }
    if (status === 401 || status === 403) return { kind: "auth", retryable: false, statusCode: status };
    if (status === 408 || (status != null && status >= 500)) {
      return { kind: "server", retryable: true, statusCode: status, retryAfterMs };
    }
    if (status != null && status >= 400) {
      return { kind: "invalid_request", retryable: false, statusCode: status };
    }
    if (isNetworkError(err) || (status == null && err.isRetryable)) {
      return { kind: "network", retryable: true };
    }
    return { kind: "unknown", retryable: err.isRetryable === true, statusCode: status };
  }

  if (isNetworkError(err)) return { kind: "network", retryable: true };
  if (isContextOverflowMessage(text)) return { kind: "context_overflow", retryable: false };
  return { kind: "unknown", retryable: false };
}

/** Exponential backoff with full jitter, honoring a server-requested delay. */
export function computeBackoffDelay(
  attempt: number, // 0-based index of the failed attempt
  baseDelayMs: number,
  maxDelayMs: number,
  retryAfterMs?: number,
): number {
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  // "equal jitter": half fixed, half random — keeps a floor so retries back off
  const jittered = exp / 2 + Math.random() * (exp / 2);
  const delay = retryAfterMs != null ? Math.max(jittered, retryAfterMs) : jittered;
  return Math.min(maxDelayMs, Math.max(0, Math.round(delay)));
}

/** Sleep that rejects with SessionStoppedError when the signal aborts. Clears its timer. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new SessionStoppedError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new SessionStoppedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Race a promise against an AbortSignal so a non-cooperative callee cannot keep
 * the caller waiting after an abort. Rejects with `signal.reason` on abort.
 */
export function raceAbort<T>(promise: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/**
 * Create a signal that aborts when `parent` aborts or after `timeoutMs`
 * (with `timeoutReason()`). Call `dispose()` to clear the timer.
 */
export function timeoutSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number | undefined,
  timeoutReason: () => Error,
): { signal: AbortSignal; dispose: () => void } {
  if (!timeoutMs) {
    return { signal: parent ?? new AbortController().signal, dispose: () => {} };
  }
  const controller = new AbortController();
  // Deliberately NOT unref'd: this timer may be the only thing keeping the event loop
  // alive (e.g. a hung tool with no open handles). If unref'd, Node exits with the
  // session promise still pending instead of firing the timeout. dispose() clears it.
  const timer = setTimeout(() => controller.abort(timeoutReason()), timeoutMs);
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  return { signal, dispose: () => clearTimeout(timer) };
}
