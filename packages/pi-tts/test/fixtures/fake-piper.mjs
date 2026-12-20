#!/usr/bin/env node
/** A Piper stand-in: consume text on stdin and write the requested WAV output file. */

import { appendFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const outputFlag = args.indexOf("--output_file");
const outputFile = outputFlag >= 0 ? args[outputFlag + 1] : undefined;
let text = "";
for await (const chunk of process.stdin) text += chunk.toString();

function record(event) {
  if (!process.env.FAKE_PIPER_LOG) return;
  appendFileSync(process.env.FAKE_PIPER_LOG, `${JSON.stringify({ event, text, args })}\n`);
}

record("start");
if (!outputFile || outputFile === "-") throw new Error("fake-piper requires a WAV output file");
writeFileSync(outputFile, "fake wav data");
record("end");
