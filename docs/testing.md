# Testing extensions

The suite runs under Vitest with `pool: "forks"` and `isolate: true`, because extension tests spawn
real processes and load Pi's own runtime. Nothing in the suite needs a model, an API key, or the
network.

```bash
npm test                                  # everything
npx vitest --run packages/pi-bg-tasks    # one package (the `test` script already passes --run)
npm run test:watch
```

## What the harness does

`test/helpers/extension.ts` exports `loadExtension`, which is how every package test starts:

```ts
import { loadExtension, packageDir, type LoadedExtension } from "../../../test/helpers/extension.ts";

let ext: LoadedExtension;

beforeAll(async () => {
  ext = await loadExtension({ packageDir: packageDir("pi-bg-tasks") });
});

afterAll(() => ext?.dispose());
```

`loadExtension`:

- points `PI_CODING_AGENT_DIR` at a **temp agent dir** before importing, so anything the extension
  derives from `getAgentDir()` (log directories, settings lookups) is inside the test;
- **deletes every extension-owned configuration variable** for the lifetime of the load, and puts the
  shell's values back when the last load in the file is disposed. An ambient `PI_TAKEOVER_MAX_CHAIN` or
  `PI_MEMORY_FILENAME` therefore reaches an extension only when the test names it in `env:` — read at
  module load or at call time. `test/helpers/hermetic-env.ts` (a Vitest `setupFiles` entry) deletes the
  same list before each test file is imported, which covers the three ways a load-time scrub cannot reach:
  a test file that imports its extension's source directly, Pi's own loader in `test/load.test.ts`, and a
  child process a test starts, such as the real `pi` of `pi-takeover`. The list itself lives in
  `test/helpers/config-env.mjs` (a plain `.mjs` module with a `.d.mts` beside it, so `tsc` can see it and
  a plain `node` script can import it), because the dev scripts that start a throwaway `pi` —
  `scripts/extension-smoke.mjs` — have to scrub exactly what the suite scrubs. `test/repo.test.ts` checks
  both: that the list matches what the packages read, and that any script which spawns a `pi` in a
  temporary agent dir imports the list instead of spreading `process.env`.
- imports the package entry point and calls its factory with a **recording `ExtensionAPI`** built on
  a Proxy: `registerTool`, `on`, `registerCommand`, and friends are captured, and unimplemented members
  throw with a message telling you to add them to the harness, so tests never silently skip a code path
  the extension added (`appendUsage` is the explicit opt-in exception described below);
- exposes `tools`, `commands`, `handlers`, `sent`, `calls`, and `usageRecords` for assertions, plus
  `modelsSet`, `thinkingLevelsSet` and the mutable `modelSet.ok` (what `pi.setModel` answers, which is
  how a test says the host refused a model) for extensions that change the model;
- `callTool(name, params, { signal, onUpdate, context })` runs a registered tool's `execute` with a
  hand-built `ExtensionToolContext`; `context` overrides land on the context, which is how you set
  `model`, `thinkingLevel`, `cwd`, `sessionId`, or `sessionFile`;
- `emit(event)` delivers lifecycle events to the handlers the extension registered, which is how
  reload, adoption, and shutdown behaviour is tested:

  ```ts
  await ext.emit({ type: "session_shutdown", reason: "quit" });
  ```
- `runCommand(name, args, context)` runs a registered slash command's handler, and `ext.sent` collects
  what the extension sent back into the session with `pi.sendUserMessage`. `pi-takeover` is the package
  that uses both most: a tool queues work, and a command is the only context Pi lets replace a session
  from, so the queue is tested through the tool and the replacement through the command.
- `dispose()` restores the environment and removes the temp directories.

Options: `{ packageDir, entry, cwd, agentDir, env, settings, appendUsage }`. `settings` supplies the
effective object returned by `pi.getSettings()` for extensions that read it after runtime binding
(currently `pi-tts`). `appendUsage: true` exposes the Pi 1.12+ `pi.appendUsage` API and records its
arguments; the default models an older host without that API. Reusing `agentDir` across two loads
models a reload: the same on-disk configuration with a fresh runtime.

Two small helpers come with it: `test/helpers/wait.ts` (`waitFor`, `isAlive`) for watching real
processes, and `test/helpers/env.ts` (`withEnv`) for scoping environment variables.

## Driving a real Pi

Unit tests fake the parts Pi would otherwise provide. Where the behaviour _is_ Pi's — a session being
replaced, a system prompt reaching a model, a transcript being written — a faked part proves the shape
of the call and nothing more. `packages/pi-takeover/test/session.test.ts` therefore starts a real
`pi --mode rpc` (the one pinned in `devDependencies`) in a temporary agent dir and working dir, with
`-ne` so nothing outside the test loads, and talks the protocol by hand.

The model is `packages/<package>/test/fixtures/fake-model.ts`: an extension registering a `fake`
provider whose `streamSimple` answers from rules matched against the transcript it was shown, and
appends what every call was shown to `PI_FAKE_LOG`. Rules rather than a turn counter because Pi builds a
fresh extension instance per session, so anything counted in the fixture restarts when a session does.
Reading the log is how a test sees the context of a session it did not start.

The same fixture drives the manual version, which prints the whole flow instead of asserting on it:

```bash
npm run smoke -- pi-takeover
```

That `pi` gets a scrubbed environment (the same list as the suite, plus Pi's own `PI_SESSION_*`), and the
run prints what it was configured with before anything happens — a smoke run is read as evidence, so the
shell it was typed in has to be named. `PI_TAKEOVER_DEBUG` is the exception the scenario re-applies on
purpose.

## Repo-level tests

- `test/load.test.ts` loads every package through Pi's own `discoverAndLoadExtensions`, which
  resolves the package manifest and compiles the source with jiti. It asserts no load errors, no
  load warnings, and the exact tool set. This is what catches packaging mistakes that unit tests
  cannot see.
- `test/repo.test.ts` checks packaging and repository conventions: names, `pi.extensions` entries,
  peer-only host packages, READMEs, test presence, and root-manifest sync.

## Patterns that work

**Drive behaviour through the tool, not through internals.** `bash`, `bg_stop`, `bg_wait`, and
`subagent` are what the model sees; testing them keeps refactors free. That is why the extensions are
still single-file modules: the tests pin behaviour first.

**Real processes are the point.** `pi-bg-tasks` tests spawn real `sleep` and `seq` commands, assert
that a backgrounded pid is alive, stop it, and then poll with `waitFor(() => !isAlive(pid), …)`. Keep
the sleeps short and always clean up: end each test by stopping what it started, or emit
`{ type: "session_shutdown", reason: "quit" }` in `afterAll`.

**Stub an external CLI with a fixture.** `pi-subagent` spawns `pi`, so
`packages/pi-subagent/test/fixtures/fake-pi.mjs` stands in for it: it speaks the slice of
`pi --mode json` the extension parses and writes what it was invoked with into a temp directory the
test reads back. The extension finds its entry point through `process.argv[1]`, so tests wrap the
call in `withPiArgv(fakePi, …)`. `packages/pi-subagent/test/session.test.ts` complements this with a
real Pi and the scripted provider, covering the nested process and inherited `-e` flags end to end.

**Assert on the prompt an extension produces, not on how it built it.** An extension that shapes the
system prompt registers no tool, so the harness's `emit` is the whole interface: fire
`before_agent_start` with the `systemPromptOptions` Pi would pass, and assert on what the handler
left behind. `packages/pi-memory/test/injection.test.ts` is the worked example: which scopes are
injected and in which order, the shape of the section it owns against what Pi's own
`loadProjectContextFiles` returns (and that Pi still does not load `MEMORY.md` itself), deduplication
through a symlink, one read per session and what a session boundary (`session_start`) re-reads, and
where the model-facing note sits relative to the `<memory>` tags. Import prompt text from the
extension instead of copying it into a test: assert the structure that has to hold, so rewording the
text stays a deliberate edit to the extension rather than a test failure.

**Assert on cost and usage numbers where they are the feature.** The subagent's value is that token
and cost totals from a nested process reach Pi's session accounting, so the tests assert sums,
per-component costs, and that context size is the largest single response rather than the sum.

## Gotchas

- **Vitest caches modules per test file.** An extension that reads configuration at module load
  (job registries, log directories, `PI_SUBAGENT_MAX_DEPTH`) needs `vi.resetModules()` before a
  second `loadExtension()` in the same file, otherwise the second load reuses the first load's
  module state and environment. The confusing symptom is paths: a directory the extension derived
  from `getAgentDir()` at import time belongs to the _earlier_ load, so files land somewhere the
  test is not looking and every assertion on them is ENOENT. When a test asserts on such a path,
  pass an explicit `agentDir` (from `makeTempDir()`) to every load and reset modules before each one.
- **A test that models a `/reload` has to actually reload.** Same cause as the last gotcha, but it fails
  silently in the other direction: a second `loadExtension()` without `vi.resetModules()` hands back the
  same module instance, so the test proves that a module-level variable survived a call to a helper. Any
  assertion about behaviour that only exists on disk — a queue `pending.json` still holds — passes for the
  wrong reason, and the module state the test was pretending to replace goes on masking bugs. The way to
  tell a real reload from a cached one is an assertion the cached module cannot pass: delete the file
  between the two loads and expect the second load to have forgotten it
  (`packages/pi-takeover/test/extension.test.ts`).
- **A faked dialog has to be able to stay unanswered.** An extension that asks the user something passes
  Pi an `opts` object (`signal`, `timeout`), and Pi resolves the dialog to its default when either fires —
  in rpc mode that is the _only_ thing that can end the wait, because a dialog there is an
  `extension_ui_request` and an unattended driver never answers one. A test whose fake `confirm` answers
  immediately cannot tell a bounded question from an unbounded one. Leave the fake's promise unresolved,
  assert what the extension passed in `opts`, settle the wait with the event that ought to settle it, and
  `Promise.race` the result against a timer so an unbounded wait fails as an assertion rather than as a
  timeout (`packages/pi-takeover/test/apply-window.test.ts`).
- **A state file is input, not only output.** Anything an extension keeps in the agent dir is shared with
  another pi by design, so a suite that only ever lets the extension write it never sees what arrives from
  the other side. Hand-write the file — a path where a name belongs, a date that is not a date — and assert
  that nothing escaped the folder or got announced as a number
  (`packages/pi-takeover/test/state-file-names.test.ts`).
- **The window between two steps is where the bugs are.** Code that moves state from a file into a session
  has a moment in the middle when the state is nowhere, and a test that looks only before and after cannot
  see it. Hold the middle open — a faked `newSession()` whose promise the test has not resolved, a settle
  that has not come — and assert from the disk rather than from the closure.
- **Environment is process-wide.** Load options set `process.env` before import and restore it in
  `dispose()`. Do not rely on env changes made after a load to affect module-level constants.
- **The suite is hermetic against the shell that runs it.** Every package reads configuration from
  `PI_*` variables, and `test/env-hermetic.test.ts` fails if the harness lets a login shell's values in.
  So do not set one of those variables on `process.env` and hope a load picks it up — name it in
  `loadExtension({ env })`, which wins over anything ambient. If a package starts reading a new `PI_*`
  variable, add it to `EXTENSION_CONFIG_ENV_KEYS`; `test/repo.test.ts` checks the list against what the
  packages actually read, in both directions. Verify it any time with
  `PI_TAKEOVER_MAX_CHAIN=100 PI_MEMORY_FILENAME=HOST-NOTES.md PI_BG_TASKS_KEEP_RUNNING=0 npm test` — that
  is the suite with a hostile shell, and it must be as green as a clean one. With
  `pool: "forks"` and `isolate: true` every test file runs in its own process (two files in one run print
  different `process.pid`s), so nothing a file leaves in `process.env` reaches another file's tests, and a
  load that is never disposed cannot poison a later file — it only leaks its temp directories.
- **Every load needs its `dispose()`, even after a teardown event.** A test that emits
  `session_shutdown` in its own body and then forgets the load leaks the temp working directory the
  harness made for it — a whole-suite run ends with directories in the temp dir, and they are only found
  by counting them after a green run. Emitting the shutdown twice is a no-op, so an `afterEach` can
  always emit and dispose; do not clear the variable to skip it.
- **The tool context is not Pi's.** The harness builds a context object, so features that need a real
  session (UI dialogs, `executeTool`) are unavailable; `modelRegistry` is a stub whose `find` answers
  for any provider and id, which is enough to look a recorded model up but nothing else. If an
  extension reaches for something missing, the harness throws with instructions: either add a stub to
  the harness or cover that part in a real `pi` session with `npm run dev`.
- **The context's `signal` starts aborted.** `makeToolContext` builds `signal: AbortSignal.abort()`, because
  most of what the suite exercises is a tool call obeying an Escape that already happened. An extension that
  skips work on a run being interrupted therefore does nothing in every test of it, and passes. Pass
  `signal: new AbortController().signal` where the turn is meant to be alive, and keep one test for the
  aborted case (`packages/pi-context-nudge/test/nudge.test.ts`).
- **Session reads have defaults, so name the ones that matter.** The harness answers `getBranch: () => []`
  and `getContextUsage: () => undefined` — an empty branch and a context Pi has not measured. Those are
  deliberately the empty answers, not plausible ones: an extension that decides on a percentage reads
  `undefined` and says nothing, so a test that forgets to supply it fails its positive assertion instead of
  quietly agreeing that nothing should happen.
- **Kill timers are cancelled, but a kill still takes a moment.** `pi-bg-tasks` cancels the timer of
  every wait that returns early and unrefs the SIGTERM→SIGKILL escalation timer, so a finished tool
  call never holds the process open. A worker can still sit until a killed command actually exits. A
  stop has two grace windows when the task's shell dies while something in its process group ignores
  SIGTERM, so a shutdown assertion on that shape budgets for two, and a test that asserts a stop is
  _fast_ must use a task whose whole group dies on the first signal. Leftover-group polling stays
  unref'd for shutdown waits that may be abandoned; public `bg_stop` and the abort path in
  `runWithTimeout` instead hold a scoped, ref'd keep-alive while their tool call is pending.
  `print-mode.test.ts` covers a one-shot process with no other ref'd handles left.
- **Marker sleeps must be unique across test files.** A `pi-bg-tasks` test that wants to see the
  processes a task left behind scans `/proc` for a distinctive command line (`^sleep 143$`), because a
  finished task's result carries neither pid nor group id. The scan is process-global and Vitest runs
  files in parallel forks, so a marker reused in another file makes two tests see each other's
  processes. Pick the next free number.
- **Behaviour that lives per runtime needs a second process.** A cross-session bug — one pi process
  reaching into another's state — cannot be reproduced inside one runtime, because each load has its
  own module registry. Spawn a fixture that loads the same entry in its own process:
  `packages/pi-bg-tasks/test/fixtures/foreign-runtime.mjs` drives `test/cross-process.test.ts`.
- **`kill(pid, 0)` says yes to a zombie.** A signalled child stays in the process table until its
  parent reaps it, and killing a zombie succeeds. So a liveness assertion can pass on a command that
  was already killed. `isAlive` in `test/helpers/wait.ts` reads `/proc/<pid>/stat` and treats `Z` as
  finished (the extension does the same). Run helper processes with `spawn` + await `close`, not
  `spawnSync`: `spawnSync` blocks this runtime's event loop, its children are not reaped, and every
  killed job looks alive.
- **Timings are assertions too.** Prefer `waitFor` polling to fixed sleeps, and give timing-based
  assertions (the blocking mutex test) a margin wide enough for a loaded CI runner.
- **RPC commands are not serialised.** `pi --mode rpc` starts each line it reads as its own async
  handler, so a command that awaits (like `set_model`, which checks credentials) can finish after the
  one sent right after it. Send the next command when the answer to the previous one arrives —
  `packages/pi-takeover/test/session.test.ts` waits for each id before it prompts.
- **Vitest 5 hides a test's `console.log` with the default reporter**, so a probe test that prints
  diagnostics looks like it printed nothing (or like it never ran). Run it with `--reporter=verbose`.
- **Do not add a build step.** Sources are TypeScript loaded through jiti; Vitest transforms them for
  tests. `tsc --noEmit` is the only compiler in the loop.
