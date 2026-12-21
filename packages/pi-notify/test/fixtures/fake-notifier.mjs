#!/usr/bin/env node
/** A real executable standing in for the OS notification command. */

import { appendFileSync, existsSync } from "node:fs";

const log = process.env.FAKE_NOTIFY_LOG;
const gate = process.env.FAKE_NOTIFY_GATE;
const args = process.argv.slice(2);
const [title = "", text = ""] = args[0] === "--" ? args.slice(1) : args;

function record(event) {
  if (!log) return;
  appendFileSync(log, `${JSON.stringify({ event, title, text, args, pid: process.pid })}\n`);
}

record("start");
if (gate) {
  while (!existsSync(gate)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
record("end");
