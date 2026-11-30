// History compaction: token estimation, choosing what to keep verbatim, and
// chunked summarization.

import { asSchema } from "ai";
import type { Tool } from "ai";
import type { Message } from "./types.js";

export const SUMMARY_PREFIX = "Summary of the earlier conversation (older messages were compacted):";
export const CONTINUE_MESSAGE = "Please continue.";

const CHARS_PER_TOKEN = 4;

export function estimateTokensFromChars(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

function contentChars(content: unknown): number {
  return typeof content === "string" ? content.length : JSON.stringify(content ?? "").length;
}

/** Rough token estimate of messages (~4 chars/token). */
export function estimateMessageTokens(messages: Message[]): number {
  return estimateTokensFromChars(messages.reduce((sum, m) => sum + contentChars(m.content), 0));
}

/** Rough token estimate of the system prompt plus tool names/descriptions/schemas. */
export async function estimateStaticTokens(
  systemPrompt: string,
  tools: Record<string, Tool>,
): Promise<number> {
  let chars = systemPrompt.length;
  for (const [name, tool] of Object.entries(tools)) {
    chars += name.length + (tool.description?.length ?? 0);
    try {
      const schema = await asSchema((tool as any).inputSchema).jsonSchema;
      chars += JSON.stringify(schema).length;
    } catch {
      chars += 200; // unknown schema shape; rough allowance
    }
  }
  return estimateTokensFromChars(chars);
}

/**
 * Find the index where the verbatim "recent" part of the history starts so that it
 * contains the last `keepTurns` assistant turns (plus the user message(s) that led
 * into them). The split never lands on a tool message, so tool calls and their
 * results stay together. Returns messages.length when nothing should be kept.
 */
export function findRecentSplit(messages: Message[], keepTurns: number): number {
  let split = messages.length;
  if (keepTurns > 0) {
    let count = 0;
    split = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant" && ++count === keepTurns) {
        split = i;
        break;
      }
    }
    if (split < 0) return 0; // not enough turns: everything is "recent"
  }
  // pull in the user message(s) that prompted the first kept turn (or trailing user messages)
  while (split > 0 && messages[split - 1].role === "user") split--;
  return split;
}

/**
 * Split history into [older, recent], reducing keepTurns until there is something
 * older to summarize. Returns undefined when compaction is impossible.
 */
export function splitForCompaction(
  messages: Message[],
  keepTurns: number,
): { older: Message[]; recent: Message[] } | undefined {
  for (let k = Math.max(0, keepTurns); k >= 0; k--) {
    const split = findRecentSplit(messages, k);
    if (split > 0) return { older: messages.slice(0, split), recent: messages.slice(split) };
  }
  return undefined;
}

function partToText(part: any): string {
  switch (part?.type) {
    case "text":
    case "reasoning":
      return part.text ?? "";
    case "tool-call":
      return `[tool call ${part.toolName}] ${JSON.stringify(part.input)}`;
    case "tool-result":
      return `[tool result ${part.toolName}] ${JSON.stringify(part.output)}`;
    case "image":
    case "file":
      return `[${part.type}${part.mediaType ? ` ${part.mediaType}` : ""}]`;
    default:
      return JSON.stringify(part);
  }
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(0, Math.floor((maxChars - 60) / 2));
  return `${text.slice(0, keep)}\n[... ${text.length - 2 * keep} characters truncated ...]\n${text.slice(-keep)}`;
}

export function messageToText(message: Message, maxChars: number): string {
  const body =
    typeof message.content === "string"
      ? message.content
      : (message.content as any[]).map(partToText).join("\n");
  return `${message.role}: ${truncateMiddle(body, maxChars)}`;
}

/** Serialize messages into text chunks of at most ~chunkTokens each. */
export function chunkMessages(messages: Message[], chunkTokens: number): string[] {
  const maxChars = Math.max(1000, chunkTokens * CHARS_PER_TOKEN);
  const chunks: string[] = [];
  let current = "";
  for (const m of messages) {
    const text = messageToText(m, maxChars);
    if (current && current.length + text.length + 2 > maxChars) {
      chunks.push(current);
      current = "";
    }
    current += (current ? "\n\n" : "") + text;
  }
  if (current) chunks.push(current);
  return chunks;
}

export function summaryPrompt(chunk: string, previousSummary: string | undefined, index: number, total: number): string {
  const instructions =
    "Summarize the conversation below concisely, preserving all key decisions, facts, file names, identifiers, " +
    "open questions, and the current state of the work. Focus on what was accomplished and what is essential " +
    "for continuing the task. Output only the summary.";
  if (!previousSummary) {
    return `${instructions}\n\n${total > 1 ? `Conversation (part 1 of ${total}):` : "Conversation:"}\n\n${chunk}`;
  }
  return (
    `${instructions}\n\nHere is the summary of the earlier parts of the conversation:\n\n${previousSummary}\n\n` +
    `Update it to also cover the next part (part ${index + 1} of ${total}), returning a single combined summary:\n\n${chunk}`
  );
}
