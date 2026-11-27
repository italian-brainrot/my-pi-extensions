/**
 * A scripted model for tests: no network, no reasoning, no waiting.
 *
 * Load it with `-e` next to the extension under test and select `fake/fake`. Every call answers from the
 * first rule of `PI_FAKE_RULES` whose condition matches the transcript it was shown, so behaviour depends
 * on what the session holds rather than on a counter this file cannot trust.
 *
 * Two knobs make this the fixture a context-threshold extension needs:
 *
 *   PI_FAKE_CONTEXT_WINDOW  the window the model declares (default 200000)
 *   PI_FAKE_USAGE_TOKENS    what every response reports as the context it was shown (default 2)
 *
 * Pi's context estimate reads the last assistant usage, so a window of 10000 and a usage of 8000 is a
 * session sitting at 80% from its first response on — a percentage no amount of scripted text would reach.
 * A test that runs near the top of a small window also has to switch compaction off, since that window is
 * what Pi's own reserve is measured against.
 *
 * Each call appends what it was shown to `PI_FAKE_LOG`: how many user messages the transcript held, their
 * text, and the last one. Reading that log is how a test sees the context of a session it did not start,
 * including whether a message the test never sent reached the model.
 */

import { appendFileSync } from "node:fs";
import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface FakeTurn {
  text?: string;
  toolCall?: { name: string; arguments?: Record<string, string | number | boolean> };
}

interface FakeRule {
  when?: {
    /** A string in the text of the latest user message. */
    lastUserIncludes?: string;
    /** A string anywhere in the transcript — an assistant tool call's arguments count. */
    transcriptIncludes?: string;
    /** A tool the transcript already called. */
    usedTool?: string;
    /** How many user messages the transcript holds. */
    userMessages?: number;
  };
  respond: FakeTurn;
}

function textOf(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  return content
    .filter((block: any) => block?.type === "text")
    .map((block: any) => String(block.text ?? ""))
    .join("");
}

function allText(messages: readonly unknown[]): string {
  return messages
    .map((message) => {
      const content = (message as { content?: unknown })?.content;
      if (!Array.isArray(content)) return textOf(message);

      return content
        .map((block: any) => {
          if (block?.type === "text") return String(block.text ?? "");
          if (block?.type === "toolCall") return `${String(block.name ?? "")}(${JSON.stringify(block.arguments ?? {})})`;
          if (block?.type === "toolResult") return textOf(block);
          return "";
        })
        .join("\n");
    })
    .join("\n");
}

function count(value: string | undefined, fallback: number): number {
  const text = value?.trim() ?? "";
  return /^\d+$/.test(text) ? Number(text) : fallback;
}

export default function (pi: ExtensionAPI): void {
  const rules: FakeRule[] = JSON.parse(process.env.PI_FAKE_RULES ?? "[]");
  const logFile = process.env.PI_FAKE_LOG;
  const contextWindow = count(process.env.PI_FAKE_CONTEXT_WINDOW, 200_000);
  const usageTokens = count(process.env.PI_FAKE_USAGE_TOKENS, 2);
  let call = 0;

  pi.registerProvider("fake", {
    baseUrl: "http://127.0.0.1:9/",
    apiKey: "fake-key",
    api: "fake",
    models: [
      {
        id: "fake",
        name: "Fake scripted model",
        api: "fake",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow,
        maxTokens: 1024,
      },
    ],

    streamSimple: (model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) => {
      const messages = Array.isArray(context.messages) ? context.messages : [];
      const users = messages.filter((message: any) => message?.role === "user").map(textOf);
      const lastUser = users.length > 0 ? (users.at(-1) as string) : "";
      const whole = allText(messages);

      if (logFile) {
        appendFileSync(
          logFile,
          `${JSON.stringify({
            call,
            cwd: process.cwd(),
            model: `${model.provider}/${model.id}`,
            reasoning: options?.reasoning,
            userMessages: users.length,
            users,
            lastUser,
          })}\n`,
        );
      }

      const rule = rules.find((candidate) => {
        const when = candidate.when;
        if (!when) return true;
        if (when.lastUserIncludes !== undefined && !lastUser.includes(when.lastUserIncludes)) return false;
        if (when.transcriptIncludes !== undefined && !whole.includes(when.transcriptIncludes)) return false;
        if (when.usedTool !== undefined && !whole.includes(`${when.usedTool}(`)) return false;
        if (when.userMessages !== undefined && users.length !== when.userMessages) return false;
        return true;
      })?.respond ?? { text: "no more scripted turns" };

      const stream = createAssistantMessageEventStream();
      const content: AssistantMessage["content"] = [];
      if (rule.text) content.push({ type: "text", text: rule.text });
      if (rule.toolCall) {
        content.push({
          type: "toolCall",
          id: `fake-call-${call}`,
          name: rule.toolCall.name,
          arguments: rule.toolCall.arguments ?? {},
        });
      }

      const message: AssistantMessage = {
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: usageTokens,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: usageTokens + 1,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: rule.toolCall ? "toolUse" : "stop",
        timestamp: Date.now(),
      };

      stream.push({ type: "start", partial: message });

      let index = 0;
      for (const block of content) {
        if (block.type === "text") {
          stream.push({ type: "text_start", contentIndex: index, partial: message });
          stream.push({ type: "text_delta", contentIndex: index, delta: block.text, partial: message });
          stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: message });
        } else if (block.type === "toolCall") {
          stream.push({ type: "toolcall_start", contentIndex: index, partial: message });
          stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: message });
        }
        index += 1;
      }

      stream.push({ type: "done", reason: rule.toolCall ? "toolUse" : "stop", message });
      stream.end(message);
      call += 1;

      return stream;
    },
  });
}
