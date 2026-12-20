#!/usr/bin/env node
/** An ffplay stand-in: record its filter arguments and verify that it can read the WAV. */

import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const inputFlag = args.indexOf("-i");
const input = inputFlag >= 0 ? args[inputFlag + 1] : undefined;

function record(event) {
  if (!process.env.FAKE_PLAYER_LOG) return;
  const contents = input && input !== "pipe:0" ? readFileSync(input, "utf8") : undefined;
  appendFileSync(process.env.FAKE_PLAYER_LOG, `${JSON.stringify({ event, args, input, contents })}\n`);
}

record("start");
record("end");
