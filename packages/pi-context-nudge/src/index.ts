/**
 * pi-context-nudge — one automatic note to the model when the context crosses a threshold.
 *
 * An agent working unattended fills up its own context and cannot see it happening: nothing in a
 * transcript says "you are nearly out", and the first thing to mention it is usually Pi compacting the
 * conversation out from under it. So the number Pi already computes is put in front of the model while
 * there is still room to act on it. The sentence asks for a takeover, which is what `pi-takeover` is for:
 * a handoff written at three quarters of a window costs nothing, while one forced by a compaction starts
 * from a summary of work the agent no longer has.
 *
 * What happens. At the end of a turn that can continue — `turn_end`, the first point in a run where that
 * turn's tool results are in the session, so the number read there is the one the next request would be
 * sent with — Pi's context estimate is read. At or above the threshold, and only the first time, the
 * sentence goes into the session as a user message queued with `deliverAs: "steer"`: Pi drains that queue
 * before its next model request, so the model reads it inside the same run, at a boundary that is never
 * between a tool call and its result. A response ending in `stopReason: "stop"` is final: queuing a steer
 * there would put the notice after that response and create an extra turn, so those turns are skipped.
 *
 * Nothing is kept in the process. The nudge is a message, so the transcript is the state: what the next
 * turn asks is whether the model can still see an earlier one, and a compaction or a branch summary after
 * it answers "no", because each of those replaces what the model sees of everything before it with a
 * summary. That is the whole of the re-arming — fill the window again after a compaction and the agent is
 * told again — and it is why a `/reload`, a resume, and a session replacement cost nothing to get right.
 * It also means an interrupted run that threw its queue away is not counted as a conversation that
 * already heard the sentence, since the message it never delivered never reached the transcript.
 *
 * The measurement is Pi's own. `ctx.getContextUsage()` is what the footer shows, built from the same
 * projected-context estimate auto-compaction triggers on, so a threshold sits on the same scale as Pi's
 * reserve rather than on a private one. Two consequences follow: right after a compaction the percentage
 * is unknown until the next model response, and nothing is sent then; and where Pi runs out of reserve
 * before the threshold is reached — a small context window with a large `compaction.reserveTokens` —
 * compaction always gets there first and this extension stays quiet.
 *
 * Configuration, read when the module loads, so a change needs a restart rather than `/reload`:
 *   PI_CONTEXT_NUDGE_AT      percentage that triggers the message (default 75; 0 turns the extension off)
 *   PI_CONTEXT_NUDGE_DEBUG=1 write what happened to stderr
 */

import type { ContextUsage, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ── Configuration ────────────────────────────────────────────────────────────

const DEFAULT_AT = 75;

const AT = configuredAt(process.env.PI_CONTEXT_NUDGE_AT);
const DEBUG = /^(1|true|yes|on)$/i.test(process.env.PI_CONTEXT_NUDGE_DEBUG ?? "");

/**
 * The sentence the model is given, exported so a test can assert on the one this extension sends instead
 * of keeping a copy that passes after the wording drifts. The percentage is the configured threshold, not
 * the measured one: the sentence reports the line that was crossed, and what the context actually
 * measured goes to the human, where the exact figure is worth having.
 */
export const NUDGE_MESSAGE = `[this is an automatic notification from Pi] ${AT}% context reached, if you have substantial work left to do, use takeover tool soon.`;

/**
 * A whole percentage, 0 to turn the extension off.
 *
 * Digits only, as with the other counts here: `parseInt` stops where the string stops, so `0x50` would
 * read as `0` — which in this package means silence — and `75.5` as `75`. Anything odd is a typo, and the
 * safe reading of a typo is the documented default, said out loud.
 */
function configuredAt(value: string | undefined): number {
  const text = value?.trim() ?? "";
  if (!text) return DEFAULT_AT;

  const parsed = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed > 100) {
    process.stderr.write(
      `pi-context-nudge: ignoring PI_CONTEXT_NUDGE_AT "${value}", which is not a whole percentage from 0 to 100; using ${DEFAULT_AT} (0 turns it off).\n`,
    );
    return DEFAULT_AT;
  }
  return parsed;
}

function debugLog(message: string): void {
  if (DEBUG) process.stderr.write(`pi-context-nudge: ${message}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Something with a notification channel, which every context has except in a mode without a UI. */
interface Notifiable {
  ui?: { notify?: (message: string, level?: "info" | "warning" | "error") => void };
}

function notify(target: Notifiable, message: string, level: "info" | "warning" | "error" = "info"): void {
  debugLog(`notify(${level}): ${message}`);
  try {
    target.ui?.notify?.(message, level);
  } catch {
    // A UI that refuses a notification is not a reason to stop watching the context.
  }
}

// ── What the model has been told ─────────────────────────────────────────────

/**
 * Whether the model can still see a nudge in this branch.
 *
 * Scanning backwards, the first of a nudge or a context reset to turn up decides it. A compaction or a
 * branch summary wins over an older nudge because both stand for the model's view of everything earlier
 * being replaced by a summary: the transcript keeps the sentence, the context does not, so the agent has
 * effectively never been told. The two are the entries Pi treats that way — a `context_edit` rewrites what
 * is projected but does not claim the earlier turns — and the walk stops at whichever comes first, so an
 * abandoned branch never lends this one a nudge or a reset it never had.
 */
function alreadyTold(ctx: ExtensionContext, message: string): boolean {
  const branch = ctx.sessionManager?.getBranch?.();
  if (!Array.isArray(branch)) throw new Error("this context has no branch to read");

  const wanted = message.trim();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as { type?: string; message?: { role?: string; content?: unknown } } | undefined;
    if (!entry) continue;
    if (entry.type === "compaction" || entry.type === "branch_summary") return false;
    if (entry.type !== "message" || entry.message?.role !== "user") continue;
    if (userText(entry.message.content)?.trim() === wanted) return true;
  }

  return false;
}

/** The text of a message's content, or undefined when it holds nothing that could be text. */
function userText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;

  const parts = (content as Array<{ type?: string; text?: unknown }>).filter((block) => block?.type === "text");
  return parts.length > 0 ? parts.map((block) => String(block.text ?? "")).join("") : undefined;
}

// ── The check ────────────────────────────────────────────────────────────────

/**
 * What Pi can say about the context right now, or undefined when it cannot say.
 *
 * A context handed to a handler belongs to a session that can be replaced underneath it, and reading a
 * stale one throws; Pi also answers with `percent: null` between a compaction and the next model response,
 * because the only usage available then describes the context the compaction threw away. Both are the same
 * thing to a caller: no number, nothing to decide on.
 */
function percentUsed(ctx: ExtensionContext): number | undefined {
  let usage: ContextUsage | undefined;
  try {
    usage = ctx.getContextUsage?.();
  } catch (error) {
    debugLog(`no context usage to judge: ${errorMessage(error)}`);
    return undefined;
  }

  const percent = usage?.percent;
  if (typeof percent !== "number" || !Number.isFinite(percent)) return undefined;
  return percent;
}

/**
 * Say it once, at the turn boundary, when it is true.
 *
 * `turn_end` is the boundary this waits for: the turn's assistant message and every tool result are
 * already persisted, so the estimate is the one the next request would carry, and a message queued here is
 * drained before that request. A final `stop` response is skipped too: its queue would produce an extra
 * turn after the final response instead of delivering the notice during work. Aborted and errored runs are
 * skipped because the loop leaves without draining anything, and a queue an interruption discards is not a
 * delivery.
 */
function consider(pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (AT <= 0) return;

  const percent = percentUsed(ctx);
  if (percent === undefined || percent < AT) return;

  let told: boolean;
  try {
    told = alreadyTold(ctx, NUDGE_MESSAGE);
  } catch (error) {
    debugLog(`cannot tell what this session was told: ${errorMessage(error)}`);
    return;
  }
  if (told) return;

  // Pi swallows a failed send of an extension message itself and reports it as an extension error, so
  // there is nothing to catch here; if it ever throws, the handler's own guard reports it and the next
  // turn asks the same question again, since nothing was written down.
  pi.sendUserMessage(NUDGE_MESSAGE, { deliverAs: "steer" });
  debugLog(`nudged at ${percent.toFixed(1)}% (threshold ${AT}%)`);

  notify(ctx, `Context at ${Math.round(percent)}%: told the agent to take over soon (the threshold is ${AT}%).`, "warning");
}

// ── Extension ────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI): void {
  pi.on("turn_end", (event, ctx) => {
    const stopReason = (event.message as { stopReason?: string } | undefined)?.stopReason;
    // A normal final response has no next turn to receive a steer. Queuing one here would append the
    // notice after that response and make Pi start another turn.
    if (stopReason === "stop") return undefined;
    if (stopReason === "aborted" || stopReason === "error") return undefined;
    // Escape has already been pressed: the run is on its way out, and its queue goes with it.
    if (ctx.signal?.aborted) return undefined;

    consider(pi, ctx);
    return undefined;
  });

  pi.registerCommand("context-nudge", {
    description: "Report context use against the takeover nudge threshold",
    handler: async (_args, ctx) => {
      if (AT <= 0) {
        notify(ctx, "Context nudges are off (PI_CONTEXT_NUDGE_AT=0).", "info");
        return;
      }

      const percent = percentUsed(ctx);
      if (percent === undefined) {
        notify(ctx, `Context use is not known yet, so nothing to compare against the ${AT}% threshold.`, "info");
        return;
      }

      let told = false;
      try {
        told = alreadyTold(ctx, NUDGE_MESSAGE);
      } catch {
        // The report says what it can see, and this is the one fact it cannot see.
      }

      const standing = percent >= AT ? `at or above the ${AT}% threshold` : `below the ${AT}% threshold`;
      const said = told ? "the agent has been told in this context" : "the agent has not been told yet";
      notify(ctx, `Context at ${Math.round(percent)}%, ${standing}; ${said}.`, "info");
    },
  });
}
