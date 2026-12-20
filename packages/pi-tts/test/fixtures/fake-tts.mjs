#!/usr/bin/env node
/** A real executable standing in for the OS TTS command; records what Pi asked it to say. */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const log = process.env.FAKE_TTS_LOG;
const countFile = process.env.FAKE_TTS_COUNT_FILE;
const gate = process.env.FAKE_TTS_GATE;
const text = process.argv[2] ?? "";

let count = 0;
if (countFile) {
  count = existsSync(countFile) ? Number(readFileSync(countFile, "utf8") || 0) + 1 : 1;
  writeFileSync(countFile, String(count));
}

function record(event) {
  if (!log) return;
  appendFileSync(log, `${JSON.stringify({ event, text, count, pid: process.pid })}\n`);
}

record("start");

// The queue test holds only the first invocation until the test releases it.
if (count === 1 && gate) {
  while (!existsSync(gate)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

record("end");
