# Notes

What this file is: how the system works where `AGENTS.md` and the code stop. Present tense, no dates,
no record of what a session did. `docs/adding-an-extension.md`, `docs/testing.md`, and each package's
README carry the conventions, the prompt-section rules, and the test harness — they are not repeated
here, and anything they already say does not belong in this file either.

## Pi runtime, beyond its own docs

Pi behaviour that its own docs do not state — read out of the installed sources or watched in a real
session, not assumed. Written against 1.4.0, with the compaction paths below re-read from 1.8.0 sources.
The pinned host is now 1.12.0 (the whole suite went green on it); where no test reaches a claim below,
read the pinned source again before relying on it.

- The loader caches extension modules by cwd (`loadExtensionsCached`). `clearExtensionCache()` — run by
  `resourceLoader.reload()`, which is what `/reload` does, or by a cwd change — is the only thing that
  discards them, and jiti itself runs with `moduleCache: false`. So a session replacement (`newSession`,
  `fork`, `switchSession`) keeps the same module instance and its top-level state and re-binds the
  existing handlers to the new session (`AgentSession.bindExtensions` is what emits `session_start`);
  only `/reload` re-runs the factories. Module state is per-process, not per-session: anything that must
  survive a reload, or be scoped to one session, goes on disk (`<agent-dir>/<package>/`) or into a
  session custom entry.
- In one-shot print/JSON mode, a takeover apply awaits the replacement run. Release its guard when that
  run starts; otherwise the incoming session's next handoff is refused and then discarded on `quit`.
  The apply token prevents an outer apply from clearing a newer nested apply. `print-chain.test.ts`
  covers consecutive handoffs, including the subagent invocation shape.
- Pi never loads the copies of `typebox` and `@earendil-works/*` that sit in a package's own
  `node_modules`: `getAliases` in `pi-coding-agent/dist/core/extensions/loader.js` rewrites those specifiers
  (and the legacy `@mariozechner/*` ones) to paths resolved out of Pi's tree, and Pi pins them exactly. So
  the versions in this repo's `node_modules` only ever reach `tsc` and Vitest, and a bump there changes what
  the types claim, never what an extension runs. jiti is not aliased — it is the compiler Pi loads our
  source with, and the same exact-pin rule applies because `foreign-runtime.mjs` imitates that loader.
- A `ctx` is bound to the session that built it. `runtime.invalidate()` marks it stale during session
  replacement and `reload()`, and its getters then throw the `assertActive` error — including inside a
  template literal in a debug line that would never have printed. Read what you need from the old ctx
  before `newSession()`/`fork()`/`switchSession()`/`reload()`; afterwards use the context handed to
  `withSession`.
- Pi creates one `AbortController` per agent run (`Agent.runWithLifecycle`) and passes that signal to
  every tool call in the run. An `abort` listener therefore outlives the call that installed it and
  fires on an unrelated Escape later in the same run. Remove every listener in the `finally` of the
  call that installed it. `ChildProcess.killed` only means a signal was sent, not that the process
  exited; escalation must use the close/group state.
- A pending tool call does not keep Node alive by itself. `pi-bg-tasks` deliberately polls leftover
  process groups with unref'd timers; public `bg_stop` and the abort path in `runWithTimeout` use a
  scoped ref'd keep-alive so one-shot Pi processes finish the tool call. Shutdown waits intentionally
  remain able to abandon those polls, so making every polling timer ref'd would change that contract.
- A tool result reaches the model only through `content`. `details` and `structuredContent` go to the
  UI and nothing else, so anything the model must see is in `content`, and whatever goes there needs
  its own cap; the full payload belongs in `details`. Pi JSON mode can still exit zero after an
  aborted or failed assistant response, so nested runners must inspect `agent_settled.aborted` and
  assistant `stopReason`, not just the process exit code. A tool that _throws_ is not special either:
  `agent-loop.js`'s `createErrorToolResult` puts the thrown message in `content: [{ text: … }]` with
  `isError`, so throwing and returning an error result differ only in the sentence the model reads.
- A custom entry appended in `newSession({ setup })` is visible through `getBranch()` in the new
  session's first `before_agent_start`, and already at its `session_start`: `AgentSessionRuntime.newSession`
  runs `setup` before `finishSessionReplacement` → `rebindSession` → `bindExtensions`, and the last of those
  is what emits the event. So a `session_start` handler can ask "did this session arrive by takeover"
  instead of guessing. That is how pi-takeover's `<takeover>` prompt section survives
  a reload or resume without any state in the process. In the `TranscriptContext` a provider sees, the
  system message carries `sections` and empty `content`, so a scripted model tests
  `message.sections.takeover` rather than the text.
- The `input` event never fires for a slash command: `AgentSession.prompt` dispatches extension commands
  before `_runInputHandlers`, and interactive-mode intercepts its built-ins (`/new`, `/resume`, `/quit`,
  `/reload`, `/compact`, `!bash`) before `prompt` is reached at all. `InputSource` is
  `"interactive" | "rpc" | "extension"`, and an rpc-driven prompt is `"rpc"` — only a CLI `--print`
  argument arrives as `"interactive"`. Anything reacting to "a human took the wheel" cannot watch `input`
  alone.
- `setModel` and `setThinkingLevel` are on the extension API, not on any context, and a replacement
  session starts from the model in settings — a model the agent chose is session-scoped and lost. The
  change has to come from an extension handler running in the incoming session: pi-takeover writes
  `{provider, id, thinkingLevel}` into the lineage entry and applies it at `session_start` with
  `reason === "new"`. That event is emitted by `AgentSession.bindExtensions`, called from
  `rebindSession` inside `finishSessionReplacement`, before its `withSession` runs, so the model is already
  right when the handoff prompt is sent. Get the `Model` with `ctx.modelRegistry.find(provider, id)`. Guard
  on the reason: on a resume the session's own later choice must win. The mirror of that rule: `ui` is on
  contexts and never on `ExtensionAPI`, so a `pi` kept at module scope can send messages and set models but
  cannot tell anyone anything.
- Pi's UI is mode-dependent in a way `hasUI` hides: print/`--no-session` bind `noOpUIContext` (`confirm` resolves
  `false` immediately, `hasUI` false), while **rpc mode binds a real UI context** whose `confirm`/`select`/`input`
  are `createDialogPromise(opts, default, …)` — they emit `extension_ui_request` and resolve only when the client
  answers, unless the extension passes `opts.timeout` or `opts.signal`. A dialog awaited by an extension in an
  unattended rpc run therefore never returns. `ctx.hasUI === true` does not mean anyone is there to answer.
- In the TUI, an extension writing diagnostics directly to stderr can make text flash in the editor. Use the
  captured `ctx.ui.notify(message, "warning" | "error")` for user-facing diagnostics: it appends a persistent
  chat warning/error. Capture `ctx.mode` and `ctx.ui` before async work, not the context itself, because session
  replacement invalidates the context.
- `ExtensionUIDialogOptions` (`signal`, `timeout`) is honoured in both real UIs, and both resolve to the dialog's
  default rather than throwing: rpc's `createDialogPromise` short-circuits on `opts.signal?.aborted` and clears its
  timeout in `cleanup`, and the TUI's `showExtensionConfirm` is `showExtensionSelector(title, ["Yes","No"], opts)` —
  an aborted signal or an elapsed timer resolves `undefined`, which the wrapper turns into `false` (the timer also
  draws a live countdown). An extension holding its own `AbortController` can therefore dismiss its own question
  from an event handler, in either mode. While a TUI dialog is open the editor slot is replaced and
  `programStatus.setBlocked("extension-dialog", { kind: "permission", message: title })` is set — a blocked program,
  not a suggestion.
- `sendUserMessage` always tags its `input` event `source: "extension"` and defaults `expandPromptTemplates` to
  **false**, so a handoff prompt or any extension-sent string starting with `/` is literal prompt text, never a
  command; pi-takeover's settle path passes `true` precisely to get its internal command dispatched. And a
  `prompt()` issued while `_isEmittingAgentSettled` is set is queued in `_deferredSettledActions` and replayed
  after the emission, when a fresh run can be started normally — that is what makes a command handler reached
  from `agent_settled` able to send another message or start a run.
- `getBranch()` is a `parentId` walk from the leaf: compaction does not drop ancestors, so a custom entry written
  at session creation stays on the branch for the session's whole life — but `navigateTree` moves the leaf and
  `fork`/`createBranchedSession` copies only the path, so both can trim entries off the branch. Neither emits
  `session_start` for the navigation itself, and a trimmed session reads as having no lineage.
- `SessionManager.getSessionFile()` is undefined only for a non-persisted session (`--no-session`, and
  `newSession()` on an in-memory runtime), while `newSession()` always mints a `sessionId` — a session without a
  file still has a stable identity, and `--no-session` gives a replacement session a fresh id.
- Pi's `getShellEnv` splits `PATH` only to test whether `<agent-dir>/bin` is already an entry: with it
  present it returns the configured string verbatim, otherwise `[binDir, currentPath].join(delimiter)` — it
  never filters. An empty entry survives, and bash, sh and libuv all read one as the child's working
  directory (`spawn(name, {env: {PATH: ":…"}, cwd})` runs `./name`). Rebuilding a `PATH` instead of handing
  one on is a behaviour change, not a refactor.
- `ctx.cwd` is the session's, not the process's: `SessionManager.open` takes the cwd from the session header
  and a replacement runtime is built with `sessionManager.getCwd()`, while `SettingsManager` — so project
  settings, and `process.cwd()` — stay where pi was started. Any path a tool resolves against itself
  (settings values, `PATH` entries) is resolved against a different directory than the child resolves it.
- Pi's settings are exactly two files, deep-merged project-over-agent: `<cwd>/.pi/settings.json` over
  `<agent-dir>/settings.json`. `deepMergeObjects` takes the project value unless the key is _absent_ there,
  so `""` and `null` override, and the loader does not validate ("a malformed value replaces instead of
  throwing"). An extension re-implementing a host tool must read the two scopes key by key and treat
  "unset" as "the key is missing", never as "the value is empty".

- The first session of any pi process starts with `session_start` reason `startup` — including one
  launched with `--session <file>` or `--continue` (`--resume` opens the session picker): `main.js`
  computes `isInitialRuntime = sessionStartEvent === undefined` and `createAgentSession` defaults the
  event to `startup`. `new`,
  `resume` and `fork` are only emitted by a session replacement inside a live process, `reload` by
  `/reload`. Outgoing mirror: `AgentSessionRuntime.newSession` tears the replaced session down with
  `session_shutdown` reason `"new"`, never `quit`, so a handler that drops queued work on
  `quit | resume | fork` must exclude `"new"` or it destroys its own takeover mid-apply. Anything keyed to
  "a run began" keys on those events, not on the process.

- `turn_end` is dispatched after that turn's assistant message and every tool result are persisted, so it is
  the first point in a run where a context reading includes them and the first where a context-only message
  can be inserted without landing between a tool call and its result. A message a `turn_end` handler queues
  with `deliverAs: "steer"` is drained by the loop's poll immediately after the boundary — before the next
  request, and even when the response had no tool calls, where the queued message is what produces one more
  turn. Pi's own between-turns compaction check runs later, inside `prepareNextTurn`, so a `turn_end` handler
  reads pre-compaction numbers and its queue survives the compaction (Pi polls again before `turn_start`).
  Queues are not drained on the `aborted`/`error` path: the loop emits `turn_end` and leaves.
- Auto-compaction emits `session_compact` while the run is still live — the threshold check runs between
  turns and again in `prepareRun` before `before_agent_start` — and `_isAgentRunActive` is true there, so a
  `deliverAs: "steer"` send is queued into that run. Between turns it would otherwise end the run:
  `_runAutoCompaction` returns `hasQueuedMessages()`, so a message a `session_compact` handler queues is
  itself what continues the run, and the loop drains it before the next request. A manual `/compact` is the
  opposite: it aborts the run first, emits the event while `prompt()` still refuses anything ("Cannot submit
  a prompt while compaction is in progress"), and leaves no run to queue into — an extension that wants the
  model told must defer to the next run's `before_agent_start`, where a queue still lands before that run's
  first request. That is pi-compaction-notice's split.
- After a compaction, every later request is shown the summary replayed as a _user_ message ("The
  conversation history before this point was compacted into the following summary: …"); that replay exists
  only in the projection. The session file keeps the `compaction` entry, not the replayed message, so a test
  asserting "the human prompted only once" reads the transcript, not what the model was shown.
- Pi 1.12 buckets tool-result usage as `Tools/summaries`, not by model. Subagent usage that must appear
  in the per-model breakdown belongs in `pi.appendUsage`; do not also leave the same usage on the tool
  result or session totals double-count it. Older hosts need the tool-result fallback. Capture the
  session id before async work and re-check it before appending; a replacement session must not receive
  the old call's usage.
- Pi 1.12 `Usage` also carries optional `imageOutput` and `cost.totalFromProvider` fields. Aggregating
  usage across processes must preserve those splits and only claim a provider-reported total when every
  observed cost does.
- `ctx.getContextUsage()` reads the same projection estimate auto-compaction triggers on, whose tokens are
  the last non-aborted assistant usage (`totalTokens || input + output + cacheRead + cacheWrite`) plus a
  char/4 estimate of everything after it. `percent` is `null` between a compaction and the next assistant
  response, and any `context_edit` or `compaction` entry newer than that usage throws the usage away and
  re-estimates the whole projection. So the percentage and Pi's compaction trigger share one scale, and a
  threshold above `1 - reserveTokens/contextWindow` can never fire.
- `pi.sendUserMessage` returns nothing: the extension-API wrapper calls the session's async version and
  attaches its own `.catch`, reporting a failure as an extension error, so the caller cannot learn that a
  message was refused. Only a replacement context's `ctx.sendUserMessage` hands back a promise. Sending while
  the agent streams requires `deliverAs` (steer or followUp) or `prompt()` throws, and Pi's queue for a
  steering message is dropped by an interactive abort — an extension that counts on delivery counts on the
  message reaching the transcript, not on the send call returning.

## MEMORY.md itself

pi-memory renders this file once per session and re-renders only at a session boundary, so an edit here
is visible to the next session and never to the one that made it. A line in this file is therefore never
evidence of what the code does now — go and read the code.

Deletion is the normal edit. A line that duplicates the code, a README, or `docs/` costs prompt space in
every session and buys nothing, and a line that has stopped being true is worse than no line.
