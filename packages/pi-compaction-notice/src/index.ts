/**
 * pi-compaction-notice — one automatic sentence to the model every time its context is compacted.
 *
 * A compaction replaces everything before the summary with the summary, and says nothing: the
 * conversation now opens with a digest the model did not write, and the agent keeps working as
 * though it still remembered what the digest dropped. It re-edits a file it "just read" three
 * turns ago — turns that are no longer in its context — and plans against details nothing visible
 * still supports. The extension spends one sentence removing that doubt.
 *
 * What happens. When the compaction was automatic — the threshold Pi checks between turns, or the
 * overflow recovery after a request that would not fit — a run is live, because that is the only
 * place Pi compacts on its own: from between turns, or from a run's preparation before its first
 * request. The sentence goes into that run as a user message queued with `deliverAs: "steer"`, the
 * same way `pi-context-nudge` sends its one; Pi drains the queue before the next model request, and
 * where the run was about to settle after the compaction, the queued message is what keeps it one
 * turn longer. That is the point — a model that learns it was compacted mid-task can re-ground
 * against the files while the summary is still all it has. Taking over is not the ask here: that
 * ship has sailed, and it is `pi-context-nudge` that asks for a handoff early enough to matter.
 * A manual `/compact` is different: Pi refuses prompts while a compaction is in progress,
 * and it has just ended the run, so there is nothing to steer into. That notice waits for the next
 * run's `before_agent_start`, where a queued message still lands before that run's first request.
 *
 * The transcript is the state, with one exception. Whether a compaction has been announced is read
 * from the branch each time it matters — walk it backwards and whichever of {a notice, a
 * compaction} comes first decides, so an older telling never answers for a newer compaction, and a
 * branch trimmed by `fork` or `navigateTree` answers for itself. Nothing has to be recomputed after
 * a `/reload`, a resume, or a session replacement. The exception is a single in-flight marker — the
 * session whose current run already carries a queued but not yet persisted notice — because during
 * a run's own preparation a notice can be queued by the compaction event and then meet the
 * `before_agent_start` scan before the queue has been drained; the marker keeps that one message
 * from becoming two. It is cleared when the run settles, and which way the scan answers then is
 * Pi's: a drained queue has left the message on the branch, and an interrupted run threw the queue
 * away, so the next run tells again.
 *
 * Configuration, read when the module loads, so a change needs a restart rather than `/reload`:
 *   PI_COMPACTION_NOTICE_DEBUG=1 write what happened to stderr
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const DEBUG = /^(1|true|yes|on)$/i.test(process.env.PI_COMPACTION_NOTICE_DEBUG ?? "");

/**
 * The sentence the model is given, exported so a test can assert on the one this extension sends
 * instead of keeping a copy that passes after the wording drifts. It is the same text on every
 * path — mid-run, or late at the start of the next run — because the scan that decides whether a
 * compaction was announced matches user messages against it exactly, and one text means one rule.
 */
export const NOTICE_MESSAGE =
  "[this is an automatic notification from Pi] your context was compacted: turns before the summary are no longer visible to you. Re-read from the files whatever your next steps depend on.";

function debugLog(message: string): void {
  if (DEBUG) process.stderr.write(`pi-compaction-notice: ${message}\n`);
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
    // A UI that refuses a notification is not a reason to stop watching for compactions.
  }
}

// ── What the branch says ─────────────────────────────────────────────────────

interface BranchState {
  /** The most recent compaction entry on the branch, or undefined when the branch has none. */
  lastCompaction?: { tokensBefore?: unknown };
  /** Whether a notice sits after that compaction, which is the model having been told about it. */
  told: boolean;
}

/**
 * What this branch can say about compactions, in one backwards walk.
 *
 * The first of a notice or a compaction to turn up decides whether the latest compaction has been
 * announced: a compaction nearer the leaf than any notice is a context the model has not been told
 * about, because everything before it reaches the model as a summary; a notice nearer the leaf is a
 * telling the model can still see. The walk then runs on to the end, because the one thing nearer
 * the leaf cannot say whether there *is* a compaction farther from it — and "no compaction at
 * all" has to stay a separate answer from "told". The whole branch is walked, so an abandoned
 * branch is never consulted: entries past the leaf are not on it.
 */
function inspectBranch(branch: unknown): BranchState {
  if (!Array.isArray(branch)) throw new Error("this context has no branch to read");

  const wanted = NOTICE_MESSAGE.trim();
  let nearer: "notice" | "compaction" | undefined;
  let lastCompaction: { tokensBefore?: unknown } | undefined;

  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as { type?: string; tokensBefore?: unknown; message?: { role?: string; content?: unknown } } | undefined;
    if (!entry) continue;
    if (entry.type === "compaction") {
      nearer ??= "compaction";
      lastCompaction ??= entry;
      continue;
    }
    if (entry.type !== "message" || entry.message?.role !== "user") continue;
    if (userText(entry.message.content)?.trim() === wanted) nearer ??= "notice";
  }

  return lastCompaction ? { lastCompaction, told: nearer === "notice" } : { told: nearer === "notice" };
}

/** The text of a message's content, or undefined when it holds nothing that could be text. */
function userText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;

  const parts = (content as Array<{ type?: string; text?: unknown }>).filter((block) => block?.type === "text");
  return parts.length > 0 ? parts.map((block) => String(block.text ?? "")).join("") : undefined;
}

/** The branch, or undefined when this context cannot produce one; a scan never fails a handler. */
function branchOf(ctx: ExtensionContext): unknown[] | undefined {
  try {
    const branch = ctx.sessionManager?.getBranch?.();
    return Array.isArray(branch) ? branch : undefined;
  } catch (error) {
    debugLog(`cannot read this branch: ${errorMessage(error)}`);
    return undefined;
  }
}

// ── What is in flight ────────────────────────────────────────────────────────

/**
 * The session whose current run already carries a queued notice, or undefined.
 *
 * A queued message is not on the branch until Pi drains it, and a run's preparation can compact and
 * then fire `before_agent_start` — the scan would queue the same sentence a second time without
 * this. Keyed by session id, because module state is per-process and outlives session
 * replacements. Cleared when the run settles, which ends the window: after that the notice is on
 * the branch, or its queue was discarded and the branch says so.
 */
let inFlight: string | undefined;

function sessionIdOf(ctx: ExtensionContext): string {
  try {
    return ctx.sessionManager?.getSessionId?.() ?? "";
  } catch (error) {
    debugLog(`no session id to key the in-flight notice by: ${errorMessage(error)}`);
    return "";
  }
}

// ── Telling ──────────────────────────────────────────────────────────────────

/**
 * Queue the sentence into the live run.
 *
 * Pi swallows a failed send of an extension message itself and reports it as an extension error, so
 * there is nothing to catch here; if the queue is later dropped, nothing was written down and a
 * following run's scan asks the same question again.
 */
function tell(pi: ExtensionAPI, session: string): void {
  inFlight = session;
  pi.sendUserMessage(NOTICE_MESSAGE, { deliverAs: "steer" });
}

export default function (pi: ExtensionAPI): void {
  pi.on("session_compact", (event, ctx) => {
    const reason = event.reason;

    // A manual /compact holds the prompt path shut while this event runs — Pi refuses a prompt
    // while a compaction is in progress — and it has already ended the run, so there is nothing to
    // steer into. The branch scan at the next run's start delivers that one.
    if (reason === "manual") {
      debugLog("manual compaction: the notice waits for the next run");
      notify(ctx, "Context compacted (manual): the agent will be told on its next prompt.", "info");
      return undefined;
    }

    // An automatic compaction only fires inside a live run — between turns or during a run's
    // preparation — so the queued message is drained by that run, before its next request.
    tell(pi, sessionIdOf(ctx));
    debugLog(`told the agent about the ${reason} compaction`);
    notify(ctx, `Context compacted (${reason}): the agent was told to re-check its state.`, "warning");
    return undefined;
  });

  pi.on("before_agent_start", (_event, ctx) => {
    const session = sessionIdOf(ctx);
    if (inFlight === session) {
      debugLog("quiet: this session already has a notice in flight");
      return undefined; // this run is already carrying the notice
    }

    const branch = branchOf(ctx);
    if (!branch) return undefined;

    const state = inspectBranch(branch);
    if (!state.lastCompaction) {
      debugLog("quiet: no compaction on this branch");
      return undefined;
    }
    if (state.told) {
      debugLog("quiet: the latest compaction was already announced");
      return undefined;
    }

    tell(pi, session);
    debugLog("the latest compaction had gone untold: queued with this run");
    notify(ctx, "The agent had not been told about the latest compaction: the notice went in with this run.", "warning");
    return undefined;
  });

  pi.on("agent_settled", (_event, ctx) => {
    // The run is over and the marker's window has closed: the notice either reached the transcript
    // — where the scan finds it from now on — or left with a discarded queue, which makes the next
    // run's scan tell again.
    const session = sessionIdOf(ctx);
    if (inFlight === session) inFlight = undefined;
    return undefined;
  });

  pi.registerCommand("compaction-notice", {
    description: "Report compactions on this branch and what the agent was told about them",
    handler: async (_args, ctx) => {
      const branch = branchOf(ctx);
      if (!branch) {
        notify(ctx, "This session has no branch to read, so compactions cannot be checked.", "info");
        return;
      }

      const state = inspectBranch(branch);
      if (!state.lastCompaction) {
        notify(ctx, "No compaction on this branch, so nothing to tell.", "info");
        return;
      }

      const count = branch.filter((entry) => (entry as { type?: string } | undefined)?.type === "compaction").length;
      const tokensBefore = state.lastCompaction.tokensBefore;
      const size =
        typeof tokensBefore === "number" && Number.isFinite(tokensBefore) ? ` covering ~${Math.round(tokensBefore / 1000)}k tokens` : "";
      const standing = state.told
        ? "the agent has been told about it in this context"
        : inFlight === sessionIdOf(ctx)
          ? "a notice is already queued for this session"
          : "the agent has not been told; it will be told as the next run starts";

      notify(ctx, `${count} compaction${count > 1 ? "s" : ""} on this branch${size}; ${standing}.`, "info");
    },
  });
}
