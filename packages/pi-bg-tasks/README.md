# pi-bg-tasks

Give Pi's `bash` tool a per-command timeout that **moves long commands to the background
instead of failing them**, plus two tools for working with those background jobs.

## What it adds

| Tool                               | What it does                                                                                                                                                                                                                                    |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bash` (replaces the built-in one) | Runs a command. Adds `timeout` (seconds, default 60) and `blocking`. When the timeout expires the command keeps running in the background and the tool returns its task ID and log path. `timeout: 0` starts it in the background immediately.  |
| `bg_wait`                          | Wait for **any** running background task to finish (like `wait -n`), then list the current task snapshot with its status, run time, output size, exit code, and log path. Finished tasks are listed once. Default timeout 3600s.                |
| `bg_stop`                          | Stop a background task by ID: SIGTERM to its whole process group, then SIGKILL after a 5s grace period. A process the task left running in that group is stopped too, including one that ignores SIGTERM while the task's own shell dies on it. |

```text
> build the project                       bash { command: "npm run build", timeout: 5 }
  Command timed out after 5s and moved to background with ID: bg-1a2b3c4d (pid 4242).
  Output is being written to: ~/.pi/agent/bg-tasks/bg-1a2b3c4d.log

  (no output yet)

  Read the log file to inspect output, bg_wait to wait for it to finish, bg_stop to kill it.
> start the dev server as well           bash { command: "npm run dev", timeout: 0 }
  Command running in background with ID: bg-7f3k2m1q (pid 4300).
> ... keep working on something else ...
> bg_wait {}                              1 task(s) finished: bg-1a2b3c4d: completed (exit 0)

  Background tasks in this session (2 tracked, 1 running):

  bg-7f3k2m1q  running (pid 4300)    1m12s   42 lines   3096 chars   ~/.pi/agent/bg-tasks/bg-7f3k2m1q.log
    $ npm run dev
  bg-1a2b3c4d  completed (exit 0)    34.2s  318 lines  21402 chars   ~/.pi/agent/bg-tasks/bg-1a2b3c4d.log
    $ npm run build
> Read ~/.pi/agent/bg-tasks/bg-1a2b3c4d.log
```

## Install

Load every extension in this repository:

```bash
pi install .
```

Or only this one:

```bash
pi install ./packages/pi-bg-tasks
```

Try it for a single run, without touching your settings:

```bash
pi -e ./packages/pi-bg-tasks/src/index.ts
```

Do not install both the repository and this package: the `bash` override would be claimed twice.
Run `pi list` to see what is configured and `pi config` to choose which resources load.

> [!IMPORTANT]
> Pi extensions run with your full user permissions. Read the source before loading it, and note
> that this extension replaces the built-in `bash` tool.

## Usage

### `bash` parameters

| Parameter  | Type    | Default  | Meaning                                                                                                                                          |
| ---------- | ------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `command`  | string  | required | Shell command to run.                                                                                                                            |
| `timeout`  | number  | `60`     | Seconds before the command is moved to the background. `0` backgrounds it immediately.                                                           |
| `blocking` | boolean | `true`   | `true` runs commands one at a time so commands that share mutable state do not interleave. `false` spawns immediately and lets commands overlap. |

A command that finishes inside the timeout behaves like the built-in tool: output is truncated to
Pi's own limits (last 2000 lines or 50 KB) and the temporary log is deleted, because the model
already has everything. Output that had to be truncated keeps its log, and the result points at it.

A command that was moved to the background returns the task ID, the pid, the log path, and the last
4 KB of output printed so far — or `(no output yet)` when the command has printed nothing. The
model is told to keep working rather than wait. That preview is always whole characters: a window that
would begin or end inside a character drops that character, and the byte count beside it is the window
taken from the log, not the length of the text shown.

A command that cannot be handed to a shell at all is refused the way the other things a command needs in
order to start are — with a sentence naming what is wrong, not an errno. The whole command is one `-c`
argument, so one longer than the kernel lets an argument be (131071 bytes on a Linux with 4 KiB pages,
`shellCommandPrefix` included) is answered with its size and the limit in the message; so is a command
holding a null byte, and so is a log file that cannot be opened. A call that makes no sense — an empty
`command`, a `timeout` outside its range — is the only thing this tool throws instead of answering.

A command whose process was never created is never presented as a running task. `spawn` fails that way for a
session whose `PATH` has no `bash` — the default shell is deliberately never checked — and for a configured
shell script whose `#!` interpreter is missing. Run in the foreground it is a command that exited 127 with the
reason in its output; started with `timeout: 0` it is an error naming that reason, with no task ID, no pid, and
nothing left in the log directory. A pid in a result is always a pid the operating system handed out, and a
sidecar always names a real process.

Finished results also carry `structuredContent` (`output`, `truncated`, `exit_code`,
`wall_time_seconds`, and `full_output_path` when truncated) so programmatic callers such as
codemode scripts can read them. Commands that were moved to the background have no result yet, so
they return only the task text.

### What `bg_wait` reports

`bg_wait` waits, then answers with one line about the wait — what finished, or that it timed out —
followed by a table of the **current background-task snapshot**, running ones first. Finished tasks in
that snapshot are consumed: each appears in one `bg_wait` result and is absent from subsequent results:

```text
bg-1a2b3c4d  completed (exit 0)  34.2s  318 lines  21402 chars  ~/.pi/agent/bg-tasks/bg-1a2b3c4d.log
  $ npm run build
bg-7f3k2m1q  running (pid 4300)  1m12s  42 lines   3096 chars   ~/.pi/agent/bg-tasks/bg-7f3k2m1q.log
  $ npm run dev
```

- **status** — `running (pid …)`, `completed (exit 0)`, `failed (exit 3)`, `killed (signal SIGTERM)`,
  and `(…, adopted)` for a job taken over from a previous runtime.
- **run time** — from spawn to exit for a finished task, so it does not keep growing; from spawn to
  now while it runs.
- **output size** — lines and characters counted from the log, which is exact while the log is under
  16 MB; beyond that the counts are prefixed with `>=` and the byte count stays exact.
- **exit code** — for finished tasks; a running task has none.
- **log path** — the file to `Read`, or `(no log: …)` if retention removed it.

Commands that finished in the foreground are deliberately not in this table: their output already
reached the model and their log is gone. Every running task gets a row until there are 100 of them, and the
newest 30 finished tasks in the snapshot get one. Both caps keep the **newest** tasks and print them oldest
first, so when a cap bites the tasks left without a row are the oldest of their kind; when anything is left out,
the sentence under the table says how many of each kind were. `details.tasks` and `structuredContent.tasks`
always carry every task in the snapshot, with
`id`, `status`, `pid`, `exit_code`, `signal`, `command`, `runtime_seconds`, `log_path`,
`log_exists`, `bytes`, `chars`, and `lines`. Finishing a wait consumes all finished tasks in that snapshot,
including any omitted by the display cap; they are not replayed by a later call.

A wait also notices tasks that were backgrounded _while it was running_, so nothing started by a
concurrent `bash` call goes unnoticed.

### Reading and stopping jobs

- Read the log file with the `Read` tool; it is a plain file that keeps growing while the job runs.
- `bg_wait` returns as soon as one job finishes, and lists the current snapshot either way — including when
  it times out or the wait itself is aborted. Finished tasks in that snapshot are consumed in all three cases.
- `bg_stop` on an already-finished job reports its final status rather than pretending to stop it, and
  stops anything that job left running in its process group.
- **What a stop reaches is the task's process group**: the shell plus every process it started. A
  command that forks a worker and lets the shell exit (`npm run dev &`, `foo &`, a forking dev server)
  finishes immediately, and the worker is still in the task's group — `bg_stop` and a real shutdown
  reach it there. It is also what a stop reaches when the task is _running_ and its shell is the member
  that dies first: the job is reported over when its shell exits, and a worker that ignores SIGTERM is
  then escalated to SIGKILL in its own right. A process that deliberately starts its own session
  (`setsid`, `systemd-run`) leaves the group and is not stopped.
- A task that was deliberately backgrounded is not killed when the run is aborted later. Aborting a
  run stops the command that call was waiting on, and nothing else.

### Running jobs survive a reload

Running job state (pid, log path, and owning process) is written next to the log, so `/reload`, `/new`,
`/resume`, and `/fork` re-adopt jobs that are still alive and `bg_stop` and `bg_wait` keep working
afterwards. Finished tasks are session-local history and are discarded at session boundaries instead of
being carried into the new session.

A task that finished but left processes running in its own process group keeps its sidecar too, for as
long as that group exists: the group id is the dead shell's pid, and the sidecar is the only record of
it. That is what lets the runtime taking the session over stop what the previous one started. Such a
record is taken over only as a hidden cleanup obligation, never as a new session's listed task, and is
dropped once the group is gone.

The in-memory task list keeps at most 200 ordinary tasks, dropping the oldest finished one when a session
passes that — but never a running task, and never a task whose process group is still waiting to be
stopped, because that entry is what `bg_stop` and a shutdown reach the group through. At a session
boundary, ordinary finished entries are removed; only hidden live-group records remain. So the list can
sit over 200 by as many entries as there are running tasks and groups left to stop, and each such entry
becomes an ordinary finished task, droppable like any other, the moment its group is gone.

| Setting                    | Default              | Effect                                                                                                                                                                  |
| -------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PI_BG_TASKS_KEEP_RUNNING` | unset (keep running) | Set to `0` to also stop jobs when the session is replaced. Jobs always stop on real shutdown (`quit`), together with whatever they left running in their process group. |

Logs live in `<agent-dir>/bg-tasks`: the directory is mode `0700` and every file in it `0600`, because
a log is command output the model was not shown in full and a sidecar carries the whole command line.
A directory or file that an older install left group- or world-writable is tightened the next time a
retention pass runs.

A log is pruned once it is older than 3 days, or once it falls outside the newest 100 logs; its
sidecar goes with it. A pass runs when a command ends and when a session starts — a session that runs
for days without reloading does not wait for a reload to keep the directory inside the cap. The log and
sidecar of a job this runtime is still running are never touched, neither are the files another live
session owns, and neither is the record of a process group that is still waiting to be stopped, so the
directory can sit over the cap by as many files as there are jobs running or groups left to stop.

The log directory is one of the things a command needs in order to start, and it is answered the way the
other two are: if it cannot be written — not writable, or something that is not a directory sitting in
its place — the tool returns an error naming the directory rather than the errno of a log file that was
never created, and it starts nothing. That answer is not remembered, so fixing the directory and running
the command again is enough.

A sidecar is written to a temp name in the same directory and renamed into place, so a session reading
the directory — which every pi sharing the agent dir does at its own start — never sees a half-written
record. A record always names a process: none is written for a command whose spawn produced no process, so
no reader is ever handed a pid that was never real. A record a reader cannot read — not valid JSON, JSON that is not an object, an object whose
`pid` is not a number — is left where it is, because it may be a live session's only record of a command
it is waiting on and the reader has nothing to go on otherwise; both it and a temp left by a process that
died mid-write then age out under the rules above. Deleting a record is what an affirmative answer
licenses — this command is over, and it left no process group behind — never the absence of one.

### Commands belong to the session that started them

`<agent-dir>/bg-tasks` is shared by every pi process: a nested `pi -p`, an RPC session, and the
`pi -p` that `subagent` spawns all load this extension against the same directory. Each sidecar
records the pid of the process that started the command, and:

- a session ignores commands another live session owns — it does not adopt them, stop them, or prune
  their logs and metadata;
- a session **does** take over commands whose owning process is gone (the dev server a crashed session
  left behind), claims them, and stops them at its own shutdown;
- a session that re-adopts commands it started itself — after a crash, where the old process died
  without stopping them — claims their sidecars so it can stop them next time.

Sidecars written before 0.1.1 carry no marker, and the process table answers the same question for
them: a command whose parent process is still alive belongs to that runtime, one reparented to init
lost its owner. Where the process table cannot be read, an unmarked command is left alone rather than
guessed at.

Before this, the damage was not limited to background jobs: a sidecar is written the moment a command
starts, foreground calls included, so a nested pi adopted the command that was running it and
SIGTERM'd its own parent as it exited — `pi -p` inside a `bash` call killed the `bash` call, which
arrived as `Command terminated by signal SIGTERM` with no timeout anywhere near the limit. If you run
a pi from a script, from a Makefile, or from an agent's shell, that is the failure you are avoiding.

Before 0.1.1 there was no ownership information, so every runtime adopted everything it found: a
nested pi killed its parent session's running commands when it exited. If you see that on an older
version, upgrade.

### Variables available to commands

Commands get Pi's session description in the environment, and inherit nothing stale from a parent
Pi process:

| Variable                           | Contents                |
| ---------------------------------- | ----------------------- |
| `PI_SESSION_ID`, `PI_SESSION_FILE` | Current session.        |
| `PI_PROVIDER`, `PI_MODEL`          | Current model.          |
| `PI_REASONING_LEVEL`               | Current thinking level. |

`<agent-dir>/bin` is put on `PATH` for every command — first, unless it is already an entry — which is
exactly the rule the built-in tool applies, the rest of it included: your own `PATH` is handed on as it
stands, separators and all. An empty entry survives because bash, `sh` and the program loader all read
one as the command's working directory, which is what a `PATH=$SOMETHING:$PATH` assembled with
`$SOMETHING` unset leaves behind. Splitting `PATH` and dropping the empty entries loses a whole search
directory the built-in tool keeps.

### Which shell runs the commands

Resolution is `settings.shellPath`, project settings of the **Pi process** working directory first,
then the agent directory, otherwise `bash`. Those two files are read once per runtime, so a settings
change needs `/reload`. Whether a configured value can be run is answered once per runtime per **working
directory the commands run in**: one value means different files in different directories, and Pi can
give a session a working directory of its own — it comes from the session header, while the process
stays where `pi` was started. On Windows, stopping a task uses `taskkill /T /F`.

A configured value is checked before anything is spawned, and the question it answers is the one the
child asks: can a command of this session run this, starting from the directory that command runs in? A
value with no path separator is looked up on the `PATH` commands get — `<agent-dir>/bin` first, then the
rest, in that order, skipping entries that hold something unrunnable, exactly as the child resolves it.
A value that does have a separator (`./mysh`, `tools/mysh`) is read relative to the directory the
commands run in, and an empty `PATH` entry means that same directory. "Found" means a regular file that
can be executed, and what gets spawned is that file by absolute path: a `PATH` that changes later cannot
pick a different shell in the middle of a session.

Nothing of that name answers `Custom shell path not found: <value>`; something there that cannot be run
answers `Custom shell path not executable: <value>`. Either way every command of the session in that
directory answers that, followed by `Cannot execute bash commands.`, instead of trying to start the
setting and reporting a command that exited 127. One thing no check of that kind can see: a script whose
`#!` interpreter is missing is a perfectly executable file, so it is started, and the failure comes back
as a spawn that produced no process: a command that exited 127 with the reason in its output, or, with
`timeout: 0`, an error naming the reason and no task at all. Pi throws its `not found` message; here
both are tool results, so the model sees the setting is broken rather than a command that failed.

`settings.shellCommandPrefix` is prepended to every command exactly as the built-in tool prepends it,
so aliases, shell functions and an environment set up by the prefix work here too. The two keys are
resolved per scope, the way Pi merges its settings: a project that sets only one of them still gets the
other from the agent settings, and a key that is _present_ in the project file wins whatever it holds —
`"shellCommandPrefix": ""` turns an agent-level prefix off, and `"shellPath": null` falls back to the
default shell. A value that is neither a string nor null is not usable and falls through to the other
scope, and a file that is not a JSON object at all answers nothing for every key: one malformed scope
does not fail the session, and does not hide the scope that is readable.

Pi resolves the default itself: `/bin/bash`, then `bash` on `PATH`, then `sh`. This extension spawns
`bash`. A machine with no `bash` gets a failure here and a working `sh` from Pi. Pi's check for a
configured value is `access(path, F_OK)`, which a directory and a non-executable file both pass, and which
is relative to the working directory, so Pi rejects a bare name outright; this extension checks what the
child will actually do with the value.

## Development

```bash
npm run dev          # pi with this repo's extensions loaded from source
npm test             # the whole monorepo suite
npx vitest --run packages/pi-bg-tasks
```

The tests spawn real processes, so they cover timeout release, killing (including the process group a
task leaves behind, and what one runtime hands to the next), the task listing and its counts, output
surviving the handover to the background, re-adoption after a reload, log retention while a session runs,
the modes on the log files, and the environment handed to commands. See
[docs/testing.md](../../docs/testing.md).
