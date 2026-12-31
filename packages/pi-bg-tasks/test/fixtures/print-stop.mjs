#!/usr/bin/env node
/**
 * A print-style runtime used to reproduce a pending bg_stop with no ref'd handles left.
 *
 * The shell dies on SIGTERM while its worker ignores it. After the shell's child handle is
 * unref'd, stopLeftoverGroup is left waiting on unref'd polling timers. Without a keep-alive
 * for the public tool call, Node exits before bg_stop returns.
 *
 * Usage: node print-stop.mjs <path-to-pi-bg-tasks-entry> <unique-sleep-seconds>
 */

import { createJiti } from "jiti";

const [entry, marker] = process.argv.slice(2);
if (!entry || !marker) {
  console.error("usage: node print-stop.mjs <extension-entry> <unique-sleep-seconds>");
  process.exit(2);
}

const handlers = new Map();
const tools = new Map();
const api = {
  registerTool(tool) {
    tools.set(tool.name, tool);
  },
  registerCommand() {},
  on(event, handler) {
    const list = handlers.get(event) ?? [];
    list.push(handler);
    handlers.set(event, list);
    return () => {};
  },
};

const jiti = createJiti(import.meta.url, { moduleCache: false });
const module = await jiti.import(entry);
await module.default(api);

const ctx = {
  cwd: process.cwd(),
  mode: "print",
  hasUI: false,
  ui: undefined,
  sessionManager: { getSessionId: () => "print-stop", getSessionFile: () => undefined },
  modelRegistry: {},
  model: undefined,
  thinkingLevel: undefined,
  tools: [],
  executeTool: async () => {
    throw new Error("unused in this fixture");
  },
};

for (const handler of handlers.get("session_start") ?? []) {
  await handler({ type: "session_start", reason: "startup" }, ctx);
}

async function main() {
  const started = await tools.get("bash").execute(
    "start",
    {
      // The worker inherits SIGTERM ignored; the shell restores its default and waits.
      command: `trap '' TERM; sleep ${marker} & echo started; trap - TERM; wait`,
      timeout: 0,
    },
    undefined,
    undefined,
    ctx,
  );
  process.stdout.write(`${JSON.stringify({ event: "started", id: started.details.id, pid: started.details.pid })}\n`);

  // Let the worker start, then drop the last ref'd timer before asking for the stop.
  await new Promise((resolve) => setTimeout(resolve, 250));
  const waited = await tools.get("bg_wait").execute("wait", { timeout: 0 }, undefined, undefined, ctx);
  process.stdout.write(`${JSON.stringify({ event: "waited", result: waited })}\n`);
  process.stdout.write(`${JSON.stringify({ event: "stopping" })}\n`);

  const result = await tools
    .get("bg_stop")
    .execute("stop", { task_id: started.details.id, reason: "print-mode regression" }, undefined, undefined, ctx);
  process.stdout.write(`${JSON.stringify({ event: "stopped", result })}\n`);
}

// Deliberately do not await main(): this is the print-mode shape where an unsettled promise
// does not itself keep Node alive. The keep-alive in bg_stop is what makes the stop finish.
void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
