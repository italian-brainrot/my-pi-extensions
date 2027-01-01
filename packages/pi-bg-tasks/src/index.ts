/**
 * bg-tasks — simple background bash tasks for pi.
 *
 * Adds a `timeout` argument to the bash tool (default 60s). After timeout,
 * the command is moved to the background with a unique ID and its output is
 * saved to a log file inside the pi temp folder. Set `timeout: 0` to start a
 * command in the background immediately.
 *
 * Two extra tools:
 *   - bg_wait — wait for ANY running background task to finish (default 1 hour), then list the current
 *     task snapshot: status, run time, output size, exit code, and log path. Finished tasks are reported once.
 *   - bg_stop — stop a background task by ID (SIGTERM, then SIGKILL)
 *
 * Behaviour worth knowing:
 *   - Running background jobs are process-scoped, not session-scoped. Their pid and log path are
 *     recorded next to the log, so a reloaded session re-adopts jobs that are still alive and bg_stop /
 *     bg_wait keep working. Finished tasks are session-local: bg_wait reports each once, and session
 *     boundaries discard finished history except for hidden process-group cleanup records.
 *   - Jobs are killed on real shutdown (reason "quit"), and so is anything a job left running in its
 *     own process group. Set PI_BG_TASKS_KEEP_RUNNING=0 to also kill them on /new, /resume, /fork and
 *     /reload (the previous behaviour).
 *   - A stop signals the job's whole process group: the shell plus everything it started, including a
 *     worker the shell forked and left behind before it exited, and including a worker that ignores
 *     SIGTERM when the shell itself dies on it. A task's sidecar is kept while its group still has
 *     processes, so the runtime that takes the session over can stop that group too.
 *   - Logs live in `<agentDir>/bg-tasks` — the directory is 0700 and every file in it 0600, because
 *     a log is command output and a sidecar is a whole command line. They are pruned by age and by
 *     count, both while a session runs and when one starts.
 *   - Both shell settings the built-in tool honours apply here: `shellPath` and `shellCommandPrefix`.
 *   - A call that cannot be made is answered with a sentence, not an errno: a working directory that is gone,
 *     a configured shell that cannot be run, a log directory that cannot be written, and a command that cannot
 *     be handed to a shell at all (longer than one argument, or holding a NUL byte). What still throws is a
 *     call that makes no sense: an empty `command`, an out-of-range `timeout`.
 *   - A spawn that produced no process is not a task: it gets no pid, no task ID, no sidecar and no row in any
 *     listing, and the reason the exec failed is what the answer says. A command that started and then failed is
 *     the other case, and it is reported as a finished command with its exit status.
 *   - Results carry `structuredContent` (as the built-in bash tool does) for programmatic callers
 *     such as codemode scripts: a finished command reports its output, a command moved to the
 *     background only its task text, and bg_wait the current task snapshot.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  constants as fsConstants,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  type Stats,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, constants as osConstants } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { TextContent } from "@earendil-works/pi-ai";
import {
  type AgentToolResult,
  type AgentToolUpdateCallback,
  CONFIG_DIR_NAME,
  createBashToolDefinition,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionToolContext,
  formatSize,
  getAgentDir,
  type TruncationResult,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// ── Constants ────────────────────────────────────────────────────────────────

const LOG_DIR = join(getAgentDir(), "bg-tasks");
const META_SUFFIX = ".json";
/** What a sidecar write renames from, so no reader can see a half-written record. See `writeMeta()`. */
const TEMP_SUFFIX = ".tmp";
/** A temp file older than this belongs to a runtime that died mid-write; a live one is renamed away. */
const TEMP_FILE_MAX_AGE_MS = 60_000;

/**
 * A log is command output the model was not shown in full, and a sidecar carries the whole command
 * line, so neither is for anyone else to read or write. Pi writes the same class of data 0600 for
 * the same reason: "Output can carry private data, so only the user may read them."
 */
const LOG_DIR_MODE = 0o700;
const PRIVATE_MODE = 0o600;

const DEFAULT_TIMEOUT_SEC = 60;
/** The shell to spawn when `shellPath` is unset. */
const DEFAULT_SHELL = "bash";
/** Same upper bound the built-in bash tool uses (max setTimeout delay). */
const MAX_TIMEOUT_SEC = Math.floor(2_147_483_647 / 1000);
const DEFAULT_BG_WAIT_TIMEOUT_SEC = 3600;
const SIGTERM_GRACE_MS = 5000;

const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const MAX_REGISTRY_SIZE = 200;

/** Logs and their metadata are removed after this age. */
const RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
/** Newest logs kept regardless of age (metadata sidecars go with them). */
const MAX_RETAINED_LOGS = 100;
/** How long a session may go without a full retention pass, however few files it starts. */
const RETENTION_THROTTLE_MS = 60_000;
/** How often a leftover process group is checked for having gone away. */
const GROUP_POLL_MS = 150;
/** How long to wait for a SIGKILLed group to be reaped before deciding it is still there. */
const GROUP_REAP_MS = 1000;

/** Model-facing limits come from pi's own truncation helpers. */
const PARTIAL_PREVIEW_BYTES = 4096;
/** Read the whole log below this size so truncation counts are exact. */
const WHOLE_FILE_READ_CAP = 8 * 1024 * 1024;
/** Cap for `structuredContent.output`, matching the built-in bash tool. */
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;
/**
 * How many bytes one argument to `execve` may hold. The whole command is one `-c` argument, so a command
 * past this cannot be started at all: Linux's `MAX_ARG_STRLEN` is 32 pages and the terminating NUL is one of
 * the bytes (measured here: 131071 bytes spawn, 131072 throw). This is not a check — the number belongs to
 * the kernel and its page size, and `spawn`'s `E2BIG` is what answers — it is only what the refusal says.
 */
const MAX_SHELL_ARG_BYTES = 32 * 4096 - 1;
/**
 * How long to wait for a spawn that produced no process to name its reason. Node emits `error` for it on the
 * turn the failure is read back, so this is a bound on the pathological case, not a normal wait.
 */
const SPAWN_FAILURE_WAIT_MS = 2000;
/** Above this size a running job's log gets flagged in tool results. */
const LARGE_LOG_WARN_BYTES = 50 * 1024 * 1024;

/** How often output is streamed to the UI, and how often adopted jobs are checked. */
const OUTPUT_POLL_MS = 300;
const ADOPTED_POLL_MS = 1000;

/**
 * Limits for counting a job's output. A whole-file scan is capped so a runaway log cannot stall a
 * tool call; past the cap the byte count stays exact and lines/chars are reported as lower bounds.
 */
const COUNT_CHUNK_BYTES = 1024 * 1024;
const COUNT_SCAN_CAP_BYTES = 16 * 1024 * 1024;
/** Commands are shown on one line in the task listing. */
const LISTING_COMMAND_CHARS = 100;
/**
 * Caps on the model-facing listing; `details.tasks` and `structuredContent.tasks` always carry every task
 * in the snapshot.
 *
 * Running tasks come first and get `LISTING_MAX_RUNNING_TASKS` rows — the newest ones, so a session that
 * started a hundred watchers still sees the hundred it last touched. Finished tasks in the snapshot get
 * `LISTING_MAX_FINISHED_TASKS` rows, also the newest. A finished task is marked as reported after the
 * snapshot is returned, so later calls do not accumulate finished history. The sentence under the table
 * counts each kind it left out, so the cap can never be described wrongly.
 */
const LISTING_MAX_RUNNING_TASKS = 100;
const LISTING_MAX_FINISHED_TASKS = 30;

/** PI_* variables the built-in tool owns; they must never leak from a parent session. */
const SESSION_ENV_KEYS = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"] as const;

// ── Types ────────────────────────────────────────────────────────────────────

type BgStatus = "running" | "completed" | "failed" | "killed" | "exited";

interface BgJob {
  id: string;
  command: string;
  cwd: string;
  /**
   * The process the spawn produced, or `undefined` when it produced none.
   *
   * `child.pid` is unset exactly when the spawn failed before there was a process to give an id to — a
   * program the child could not exec, or a fork that never happened. That is a different thing from a
   * process that started and then failed, which has a pid and an `error` or exit report of its own. No
   * placeholder goes here: a pid the operating system never handed out cannot be reported, signalled, or
   * written to a sidecar, so every reader has to answer for not having one.
   */
  pid?: number;
  logPath: string;
  metaPath: string;
  startedAt: number;
  status: BgStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the job stopped running, so run time stops growing. */
  finishedAt?: number;
  /** Present for jobs this process did not spawn (restored after reload). */
  adopted: boolean;
  /**
   * True once the job is a *background task*: spawned with `timeout: 0`, released to the background
   * at the timeout, or adopted from another runtime. Foreground commands that finished inside their
   * timeout are tracked (so they can still be killed) but are not listed or waited on as background
   * tasks, and their logs are already gone.
   */
  backgrounded: boolean;
  /** Set once a kill was requested, so an adopted job reports "killed". */
  killRequested?: boolean;
  /**
   * True while this job's sidecar exists to name a process group that still has to be stopped — a task
   * that finished while leaving processes in the group its shell led. It is what keeps the job out of the
   * registry cap: the in-memory job is what carries that obligation. See `releaseJobRecord()`.
   */
  groupRecord?: boolean;
  /** Hide this job from bg_wait: a consumed finished task or one discarded at a session boundary. */
  hiddenFromListing?: boolean;
  /** Why a spawn that produced no process failed, as the `error` event said it. */
  startFailure?: string;
  proc?: ChildProcess;
  donePromise?: Promise<void>;
  resolveDone?: () => void;
  /** Cached output counts, valid while the log's size and mtime are unchanged. */
  counts?: { size: number; mtimeMs: number; value: OutputCounts };
}

/** Shared result shape so every tool branch stays type-checked. */
interface BgToolDetails {
  id?: string;
  status?: BgStatus;
  exitCode?: number | null;
  pid?: number;
  /** Log path, only while the file still exists. */
  logPath?: string;
  /** Same as `logPath`; set when model-facing output was truncated. */
  fullOutputPath?: string;
  truncation?: TruncationResult;
  running?: string[];
  finished?: string[];
  timeout?: number;
  /** Per-task information, as reported by bg_wait. */
  tasks?: TaskInfo[];
}

interface BashParams {
  command: string;
  timeout?: number;
  blocking?: boolean;
}

type BgResult = AgentToolResult<BgToolDetails>;
type AnyToolDefinition = Parameters<ExtensionAPI["registerTool"]>[0];

// ── Registry ─────────────────────────────────────────────────────────────────

const jobs = new Map<string, BgJob>();

function newId(): string {
  let id: string;
  do {
    let suffix = "";
    for (let i = 0; i < 8; i++) {
      suffix += ID_ALPHABET[randomInt(0, ID_ALPHABET.length)];
    }
    id = `bg-${suffix}`;
  } while (jobs.has(id));
  return id;
}

/**
 * The log dir, private to whoever owns the agent dir.
 *
 * The mode given to `mkdirSync` is ignored for a directory that already exists, so an install that
 * created this one before the mode existed has to be tightened: the directory is what gates
 * everything inside it.
 */
function ensureLogDir(): void {
  try {
    mkdirSync(LOG_DIR, { recursive: true, mode: LOG_DIR_MODE });
  } catch {
    // A directory that cannot be created is reported by whatever writes into it next.
  }
  tightenPrivate(LOG_DIR);
}

/**
 * Clear the group and other permission bits of an existing file or directory. Only ever takes
 * permissions away, so a mode the user set deliberately narrow stays narrow.
 */
function tightenPrivate(path: string): void {
  let current: number;
  try {
    current = statSync(path).mode & 0o7777;
  } catch {
    return;
  }
  const wanted = current & ~0o077;
  if (wanted === current) return;
  try {
    chmodSync(path, wanted);
  } catch {
    // Not ours to tighten, or it went away between the stat and the chmod.
  }
}

/**
 * Open a file that only this user can read or write.
 *
 * The mode is both passed to `open` and set with `fchmod`: the mode argument is masked by the process
 * umask and ignored when the file already exists, and a leftover from an install that predates these
 * modes must not stay group-writable just because a command reused its name.
 */
function openPrivate(path: string, flags: "w" | "a"): number {
  const fd = openSync(path, flags, PRIVATE_MODE);
  try {
    fchmodSync(fd, PRIVATE_MODE);
  } catch {
    // The file went away or refuses to be chmod'd; the mode argument covered the normal case.
  }
  return fd;
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone, or never created.
  }
}

function logPathFor(id: string): string {
  return join(LOG_DIR, `${id}.log`);
}

function metaPathFor(id: string): string {
  return join(LOG_DIR, `${id}${META_SUFFIX}`);
}

function getDone(job: BgJob): Promise<void> {
  if (!job.donePromise) {
    if (job.status !== "running") return Promise.resolve();
    let settle: () => void = () => {};
    job.donePromise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    job.resolveDone = settle;
  }
  return job.donePromise;
}

/** What a finished job reports, shared by the exit handler and by re-adoption. */
function finishedStatus(exitCode: number | null, signal: NodeJS.Signals | null, killRequested: boolean): BgStatus {
  // An adopted job has no exit handle, so a kill we requested shows up as
  // "exited" unless the kill request itself is what ended it.
  if (signal || killRequested) return "killed";
  if (exitCode === null) return "exited";
  return exitCode === 0 ? "completed" : "failed";
}

function markDone(job: BgJob, exitCode: number | null, signal: NodeJS.Signals | null): void {
  if (job.status !== "running") return;
  job.finishedAt = Date.now();
  job.exitCode = exitCode;
  job.signal = signal;
  job.status = finishedStatus(exitCode, signal, job.killRequested === true);
  releaseJobRecord(job);
  job.resolveDone?.();
  enforceRegistryCap();
  // Retention runs when a command ends, not only when a session starts: the log dir only grows when
  // a command finishes, and a session that runs for days never reloads. This is also the moment when
  // the command's own log is no longer protected as running, so the count cap can be met exactly.
  enforceRetention();
}

function enforceRegistryCap(): void {
  if (jobs.size <= MAX_REGISTRY_SIZE) return;
  // Insertion order: drop the oldest finished job. Running jobs are never evicted silently, because that
  // would strand a live process with no way to stop it. Neither is a finished job whose sidecar was kept
  // because its process group is still there to stop: the cap exists to bound this runtime's bookkeeping,
  // and dropping that entry is what the record was kept to prevent — the task would leave `bg_wait`,
  // `bg_stop` would answer "Unknown task", and a shutdown would signal nothing.
  //
  // What bounds the registry, then, is `MAX_REGISTRY_SIZE` plus one entry per process group still waiting
  // to be stopped — the same shape the log dir's cap has, and for the same reason. Those extra entries are
  // not permanent: a group is stopped by `bg_stop` or by a shutdown, or it dies on its own, and as soon as
  // it has, the entry is an ordinary finished job and the next pass over the cap drops it. A session that
  // daemonises a thousand times has a thousand live process groups, and no cap on a map of ids fixes that.
  for (const [id, job] of jobs) {
    if (job.status === "running") continue;
    // The flag is a shortcut, not an answer: it says a record was kept, and the group may be gone since.
    if (job.groupRecord) {
      if (hasLeftoverGroup(job)) continue;
      job.groupRecord = false;
    }
    jobs.delete(id);
    if (jobs.size <= MAX_REGISTRY_SIZE) return;
  }
}

/**
 * What happens to a finished job's sidecar.
 *
 * Usually it goes at once: the log is the durable part, and the sidecar exists only so a reload can
 * find a command that is still running. One case is different. A task that forked a worker and let its
 * shell exit leaves that worker in the process group the shell led, and the group id is the dead
 * shell's pid — the sidecar is the only record of it. A replacement runtime (`/reload`, or a new pi
 * over the same agent dir) decides what it is responsible for by reading sidecars, so dropping this one
 * would leave the worker nobody can point at: it is kept while the group still exists, and retention
 * and the next adoption drop it as soon as the group is gone. A normal task, whose group went empty
 * with its shell, still loses its sidecar immediately, so the common case creates no extra files.
 */
function releaseJobRecord(job: BgJob): void {
  if (hasLeftoverGroup(job)) {
    writeMeta(job);
    job.groupRecord = true;
  } else {
    job.groupRecord = false;
    unlinkQuietly(job.metaPath);
  }
}

function describeJob(job: BgJob, includeId = true): string {
  const label = includeId ? `${job.id}: ` : "";
  if (job.status === "running") return `${label}running (pid ${job.pid ?? "unknown"})`;
  const code = job.exitCode !== null ? `exit ${job.exitCode}` : job.signal ? `signal ${job.signal}` : "code unknown";
  return `${label}${job.status} (${code})`;
}

function logSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

// ── Environment and shell resolution ─────────────────────────────────────────

let cachedShellConfig: ShellConfig | undefined;

/**
 * What the built-in tool takes from settings, read once per runtime.
 *
 * This is what the user _configured_. Whether a configured `shellPath` can be run is deliberately not part
 * of it: that answer belongs to the directory the command runs in, and one runtime can run commands in more
 * than one (see `resolveShell()`).
 */
interface ShellConfig {
  /** The configured `shellPath`, `~`-expanded; empty when unset. */
  configured: string;
  /** Pi's `shellCommandPrefix`, empty when unset. */
  commandPrefix: string;
}

/** What one working directory decided about `shellPath`. */
interface ResolvedShell {
  /**
   * The program to spawn: the literal default when `shellPath` is unset, otherwise the file the check
   * found, as an absolute path, so the child cannot resolve the same setting to a different file.
   */
  shell: string;
  /**
   * Set when `shellPath` is configured but cannot be run: the tool then refuses every command, and says
   * which half is wrong — nothing of that name is on PATH, or something is there that cannot be run.
   */
  brokenShellPath?: { path: string; reason: "not found" | "not executable" };
}

/**
 * One settings key, resolved as the innermost scope that _mentions_ it: the project settings of the pi
 * process working directory, then the agent dir.
 *
 * Pi reads both files and deep-merges them, and its merge keeps a project value whenever the key is
 * present — `deepMergeObjects` skips only an `undefined` value — so a JSON `""` or `null` in a project
 * file overrides whatever the agent scope holds. That is how a project switches an agent-level
 * `shellCommandPrefix` or `shellPath` off, and resolving a key as "the first scope with a non-empty
 * string" silently ignores the request. A value that is neither a string nor null cannot be handed to a
 * shell, so it falls through to the next scope.
 */
function configuredSetting(key: string): string | null | undefined {
  for (const file of [join(process.cwd(), CONFIG_DIR_NAME, "settings.json"), join(getAgentDir(), "settings.json")]) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      // A missing, unreadable or malformed scope answers nothing; the other one may.
      continue;
    }
    // A scope has to be an object to mention a key. `JSON.parse("null")` succeeds and answers `null`,
    // and `Object.hasOwn(null, key)` throws out of the tool, so one file written by a script with an
    // unset variable would fail every command of the session with a message naming neither file. Pi
    // reports the bad read and carries on with an empty scope; a scope that is not an object is one.
    if (parsed === null || typeof parsed !== "object") continue;
    if (!Object.hasOwn(parsed, key)) continue;
    const value = (parsed as Record<string, unknown>)[key];
    if (value === null || typeof value === "string") return value;
  }
  return undefined;
}

/** The string a setting holds, or "" for unset and for an explicit null. */
function configuredString(key: string): string {
  const value = configuredSetting(key);
  return typeof value === "string" ? value : "";
}

function shellConfig(): ShellConfig {
  cachedShellConfig ??= readShellConfig();
  return cachedShellConfig;
}

function readShellConfig(): ShellConfig {
  const commandPrefix = configuredString("shellCommandPrefix");
  // An explicit null or "" leaves shellPath unset, and unset means the default shell: `bash` here. How
  // the default is found differs from Pi and the README says so.
  const configured = configuredString("shellPath").trim();
  // A leading `~`, the way pi normalizes it.
  return { configured: configured.startsWith("~") ? join(homedir(), configured.slice(1)) : configured, commandPrefix };
}

/**
 * One answer per working directory, and the shape of the rule "the shell is chosen once per runtime".
 *
 * The settings themselves are read once. What is keyed by directory is the answer to "can this be run, and
 * where is it", because a relative `shellPath`, or a bare name with a relative or empty `PATH` entry, names
 * a different file in each directory the commands run in. A runtime usually has one such directory, and Pi
 * can give it another without restarting: `SessionManager.open` takes the cwd from the session header, so a
 * resumed or forked session runs its commands somewhere else while this process, and this cache, stay.
 * A directory that has been asked is never asked again, so a settings change still needs `/reload`.
 */
const shellsByCwd = new Map<string, ResolvedShell>();

function resolveShell(cwd: string): ResolvedShell {
  const { configured } = shellConfig();
  // The default is never checked: refusing `bash` by name would blame a setting nobody configured, so its
  // own failure is what reaches the model. Documented in the README.
  if (!configured) return { shell: DEFAULT_SHELL };
  // Resolved once, absolute: every relative thing below — the value itself, a relative `PATH` entry — is
  // relative to the directory the child runs in, not to wherever pi was started.
  const base = resolve(cwd);
  const answer = shellsByCwd.get(base);
  if (answer) return answer;
  const resolved = findConfiguredShell(configured, base);
  shellsByCwd.set(base, resolved);
  return resolved;
}

/**
 * The `PATH` a command of this session gets, as a value for the environment.
 *
 * Pi's `getShellEnv` (utils/shell.js), exactly: the configured string is split into entries only to decide
 * whether pi's bin dir is already one of them, and otherwise handed on verbatim. Rebuilding it is not a
 * no-op — `filter(Boolean)` drops an empty entry, and bash, sh and libuv all read an empty entry as the
 * command's working directory. A session whose `PATH` was assembled as `PATH=$SOMETHING:$PATH` with
 * `$SOMETHING` unset therefore loses a whole search directory under a rebuilt `PATH`, and runs the command
 * with the built-in tool. It is also the branch this extension used to share, before one function started
 * building the PATH for both the check and the environment.
 */
function commandPathValue(): { key: string; value: string } {
  const key = Object.keys(process.env).find((name) => name.toLowerCase() === "path") ?? "PATH";
  const current = process.env[key] ?? "";
  const binDir = join(getAgentDir(), "bin");
  const hasBinDir = current.split(delimiter).filter(Boolean).includes(binDir);
  return { key, value: hasBinDir ? current : [binDir, current].filter(Boolean).join(delimiter) };
}

/**
 * The directories a bare command name is searched in, in order, absolute.
 *
 * Derived from `commandPathValue()` — the same string the child is handed — so the check and the child
 * cannot drift. Each entry is read relative to the directory the command runs in, because that is the
 * directory the child reads it in: an empty entry is that directory itself, which is how an entry left empty
 * by an unset shell variable behaves for bash, for sh and for libuv.
 *
 * This is not this process's `PATH`. libuv resolves a bare program name against the *child's* environment,
 * which is what makes `shellPath: "bash"` work at all, and pi's bin dir is the documented place for the
 * user's own executables — the one directory every command of the session can see.
 */
function commandSearchDirs(cwd: string): string[] {
  return commandPathValue()
    .value.split(delimiter)
    .map((entry) => resolve(cwd, entry));
}

/**
 * What to spawn for a configured `shellPath` in one working directory, or why nothing can be.
 *
 * "Can be run" means a regular file this user may execute, because that is what the child is about to do
 * with it. Pi's own check is `access(path, F_OK)`, which a directory and a 0644 file both pass, and which
 * is relative to the working directory, so Pi rejects a bare name outright. Copying it would put the
 * failure back where the check exists to keep it: an unrunnable value reaches `spawn`, answers ENOENT or
 * EACCES, and arrives as `Command exited with code 127` — a broken setting reading as a command that
 * failed. A value with no separator is tried on the `PATH` the child gets, in order, skipping entries that
 * hold something unrunnable, which is how libuv resolves it too; a value with a separator is read relative
 * to the directory the child runs in. Either way the answer is one absolute path and that path is what gets
 * spawned: resolving a bare name twice, once here and once by libuv, can land on two different files.
 *
 * What no check of this kind can see is a script whose `#!` interpreter is missing: it is a runnable file,
 * it starts, and it fails as a command. The README says so.
 */
function findConfiguredShell(configured: string, cwd: string): ResolvedShell {
  const bare = !(configured.includes("/") || configured.includes("\\"));
  const candidates = bare ? commandSearchDirs(cwd).map((dir) => join(dir, configured)) : [resolve(cwd, configured)];
  let blocked = false;
  for (const path of candidates) {
    const answer = shellCandidateState(path);
    if (answer === "runnable") return { shell: path };
    if (answer === "blocked") blocked = true;
  }
  // Never spawned — `execute` refuses on this — but the value has to be carried for the message, which
  // quotes what the user wrote rather than the path that was searched.
  return { shell: configured, brokenShellPath: { path: configured, reason: blocked ? "not executable" : "not found" } };
}

/** What one PATH entry says about a candidate shell: run it, skip it, or nothing there. */
function shellCandidateState(path: string): "runnable" | "blocked" | "missing" {
  let stat: Stats;
  try {
    stat = statSync(path);
  } catch {
    return "missing";
  }
  if (!stat.isFile()) return "blocked";
  // Windows has no executable bit to consult — to `access()` a `.cmd` script is no more executable than a
  // text file is — so there the question is only whether the value is a file at all.
  if (process.platform === "win32") return "runnable";
  try {
    accessSync(path, fsConstants.X_OK);
  } catch {
    return "blocked";
  }
  return "runnable";
}

/**
 * The command line handed to the shell, with `shellCommandPrefix` in front of it exactly as the
 * built-in tool does. Without it a command that relies on aliases, shell functions or an environment
 * the prefix sets up works with Pi's own tool and fails with this one.
 */
function withCommandPrefix(command: string): string {
  const { commandPrefix } = shellConfig();
  return commandPrefix ? `${commandPrefix}\n${command}` : command;
}

/**
 * Match what the built-in bash tool hands to the shell: pi's own bin dir on
 * PATH, PI_* variables describing the current session, and no PI_* leftovers
 * from a parent pi process.
 */
function buildEnv(ctx: ExtensionToolContext | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };

  const { key: pathKey, value: pathValue } = commandPathValue();
  env[pathKey] = pathValue;

  for (const key of SESSION_ENV_KEYS) delete env[key];
  if (ctx) {
    env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (sessionFile) env.PI_SESSION_FILE = sessionFile;
    if (ctx.model) {
      env.PI_PROVIDER = ctx.model.provider;
      env.PI_MODEL = ctx.model.id;
    }
    if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  }

  return env;
}

// ── Spawning ─────────────────────────────────────────────────────────────────

function writeMeta(job: BgJob): void {
  // A record names a process, or it names nothing. `pid` is undefined for a spawn that never produced a
  // process, and such a job has no group to stop and nothing to re-adopt, so writing a record for it would
  // put a made-up pid in front of every reader — a number that is someone else's process the moment it is
  // written down.
  if (job.pid === undefined) return;

  // Written to a temp name in the same directory and renamed over the target, never truncated in place.
  // `<agent-dir>/bg-tasks` is shared, and every other pi process reads these records at its own
  // `session_start`: a reader that catches a half-written file cannot tell whose record it was, and either
  // answer is bad — keeping it means adopting nothing, removing it strands a live command that another
  // session is still waiting on (see `adoptJobs()`). A rename within a directory is atomic, so a reader
  // sees either the old record or the new one. The temp is created 0600 like the record itself.
  const tempPath = `${job.metaPath}${TEMP_SUFFIX}`;
  try {
    const fd = openPrivate(tempPath, "w");
    try {
      writeFileSync(
        fd,
        JSON.stringify({
          id: job.id,
          pid: job.pid,
          cwd: job.cwd,
          command: job.command,
          logPath: job.logPath,
          startedAt: job.startedAt,
          // Who wrote this. The agent dir is shared by every pi process, and a job belongs to the
          // session that started it: see isOwnedByAnotherSession().
          ownerPid: process.pid,
          backgrounded: job.backgrounded,
          // How the job ended, which is only worth anything for the sidecar of a job that ended while
          // its process group survived. A runtime that takes the record over reports the task as it was
          // instead of guessing, and can tell it apart from a task that is still running.
          status: job.status,
          exitCode: job.exitCode,
          signal: job.signal,
          finishedAt: job.finishedAt,
        }),
        "utf8",
      );
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, job.metaPath);
  } catch {
    // Metadata is only needed to re-adopt after a reload; losing it is not fatal. A temp left behind by a
    // runtime that died here is collected by the retention walk.
  }
}

/** What a sidecar records about a job, as written by writeMeta() and read back by adoptJobs(). */
interface JobMeta {
  id?: unknown;
  pid?: unknown;
  command?: unknown;
  cwd?: unknown;
  startedAt?: unknown;
  logPath?: unknown;
  ownerPid?: unknown;
  backgrounded?: unknown;
  status?: unknown;
  exitCode?: unknown;
  signal?: unknown;
  finishedAt?: unknown;
}

/** Parse a sidecar; undefined unless the file holds a JSON object, which is what a record is. */
function readMeta(metaPath: string): JobMeta | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(metaPath, "utf8"));
  } catch {
    return undefined;
  }
  // `JSON.parse` answers whatever the file holds, and `null`, `42`, `"bg-x"` and `[]` all parse. None of them
  // is a record, and `adoptJobs` decides whether to delete what it has read, so the shape is settled here
  // rather than left to the questions asked below it — an array is `typeof "object"`, so "an object" is not
  // yet "not an array" either.
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as JobMeta) : undefined;
}

/**
 * True when a sidecar's command belongs to another live runtime, and is therefore not ours to
 * adopt, stop, or prune.
 *
 * Every pi process shares `<agent-dir>/bg-tasks`: an interactive session, a nested `pi -p` (print
 * or RPC mode, including the one the subagent tool spawns), and any other pi started against the
 * same agent directory all load this extension, and each keeps its own job registry. A nested pi
 * used to adopt whatever sidecars it found and kill them on shutdown, taking out commands another
 * session was still waiting on.
 *
 * `ownerPid` names the owning runtime and is rewritten whenever a runtime adopts a job, so
 * ownership survives a reload and stays correct after a takeover. A marked sidecar is answered from
 * that field alone: if the pid has since been given to an unrelated process, the marker stays right
 * for the wrong process and the sidecar is foreign for good — never adopted, never pruned. That is
 * the cheap direction to fall in (a stale marker costs a couple of files, a wrong answer would stop
 * a command another session is waiting on), and reaching it means the pid counter wrapped past every
 * live pid while the sidecar sat there.
 *
 * A sidecar written before `ownerPid` existed carries no marker, and there the process table answers
 * the question: a command whose parent process is still alive belongs to that runtime, one reparented
 * to init lost its owner, and one whose parent is this process is ours to pick up after a reload.
 * Where the process table cannot be read, an unmarked job is left alone rather than guessed at.
 */
function isOwnedByAnotherSession(meta: JobMeta | undefined): boolean {
  const ownerPid = typeof meta?.ownerPid === "number" ? meta.ownerPid : undefined;
  if (ownerPid !== undefined) return isManagedByOtherProcess(ownerPid);

  const info = procStateAndParent(typeof meta?.pid === "number" ? meta.pid : -1);
  if (info === "absent") return false;
  if (info === undefined || !Number.isFinite(info.ppid)) return true;
  if (info.ppid <= 1) return false;
  return isManagedByOtherProcess(info.ppid);
}

function isManagedByOtherProcess(pid: number): boolean {
  return pid !== process.pid && isAlive(pid);
}

/** Listeners told about every job that becomes a background task, so a wait can pick it up. */
const backgroundListeners = new Set<(job: BgJob) => void>();

/**
 * A command refused before there was a process, in a sentence.
 *
 * Thrown so the tool can answer with it (see the bash tool's `run`) rather than let `pi` turn an errno into
 * the whole reply: `message` is the text the model reads.
 */
class SpawnRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpawnRefused";
  }
}

/**
 * Say why the log-open plus the spawn failed, in terms of what to do about it.
 *
 * Three reachable ways, and none of them names itself usefully on its own:
 *
 *   - `E2BIG` — the command is longer than one argument can be (`MAX_SHELL_ARG_BYTES`), `shellCommandPrefix`
 *     included, because the whole thing is handed to the shell as one `-c` argument.
 *   - `ERR_INVALID_ARG_VALUE` — Node refuses an argument holding a NUL byte before libuv sees it.
 *   - anything from `openPrivate` — the log dir changed between the precondition check and this open: out of
 *     space, out of file descriptors, a permission set by another process.
 *
 * Pi's own tool throws for all three, so this is not a divergence from the host; it is the one place left
 * where an environment failure would reach the model as an errno here.
 */
function spawnRefusal(shell: string, argBytes: number, error: unknown): SpawnRefused {
  const code = (error as { code?: string } | undefined)?.code;
  if (code === "E2BIG") {
    return new SpawnRefused(
      `Command is too long to start: ${argBytes} bytes in one argument, and one argument holds at most ${MAX_SHELL_ARG_BYTES} bytes. Put the command in a file and run the file.`,
    );
  }
  if (code === "ERR_INVALID_ARG_VALUE") {
    return new SpawnRefused("The command contains a null byte, which cannot be handed to a shell.");
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new SpawnRefused(`Cannot start the command with ${shell}: ${detail}`);
}

/**
 * Open the log and start the process, in one place, because both fail before there is a process and the
 * other has to be taken back with it. `spawn` reports a failure it notices after the fork through the
 * `error` event; a refusal of the arguments never reaches the fork, so nothing downstream would hear of it.
 */
function openLogAndSpawn(shell: string, arg: string, cwd: string, env: NodeJS.ProcessEnv, logPath: string): ChildProcess {
  const fd = openPrivate(logPath, "w");
  try {
    return spawn(shell, ["-c", arg], {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", fd, fd],
      env,
    });
  } finally {
    // The child duplicated the descriptors at spawn; the parent copy is not needed.
    closeSync(fd);
  }
}

/**
 * Wait for a spawn that produced no process to say why.
 *
 * `child.pid === undefined` means the exec failed, and Node emits `error` for it — with no `exit` event — on
 * the turn the failure is read back; the job's own handler marks the job over in that same turn. Either one
 * answers the question. The bound is only so that a caller can never hang on a runtime that answers neither:
 * an unanswered question here is answered as "the command never started".
 */
function spawnFailureReason(job: BgJob): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      job.proc?.removeListener("error", onError);
      resolve(value);
    };
    const onError = (error: Error) => finish(job.startFailure ?? error.message);
    const timer = setTimeout(() => finish("the command never started"), SPAWN_FAILURE_WAIT_MS);
    job.proc?.once("error", onError);
    void getDone(job).then(() => finish(job.startFailure ?? "the command never started"));
  });
}

/**
 * Start a command with stdout and stderr attached to a log file.
 *
 * The descriptors are handed to the child directly instead of wrapping the
 * command in a shell redirection: a wrapper such as `(cmd) > log 2>&1` breaks
 * heredocs, trailing line continuations, commands that end in a comment, and
 * commands that start with `(`.
 *
 * A background job must never keep the agent process alive, so its handle is unref'd when it is
 * spawned as a background task. A foreground job stays ref'd: that is what keeps the event loop
 * alive while the command is being awaited. It is unref'd when the command is moved to the
 * background.
 *
 * What reaches the shell is `shellCommandPrefix` plus the command, as in the built-in tool, and the log
 * is created private in a private directory: a log is whatever the command printed, and a sidecar is
 * its whole command line.
 */
function spawnJob(command: string, cwd: string, ctx: ExtensionToolContext | undefined, backgrounded: boolean): BgJob {
  ensureLogDir();
  const id = newId();
  const logPath = logPathFor(id);
  const metaPath = metaPathFor(id);
  // Resolved for this job's directory: the child resolves the program relative to the directory it is
  // started in, and for a configured `shellPath` this is already an absolute path.
  const shell = resolveShell(cwd);
  const shellArg = withCommandPrefix(command);

  let proc: ChildProcess;
  try {
    proc = openLogAndSpawn(shell.shell, shellArg, cwd, buildEnv(ctx), logPath);
  } catch (error) {
    // Nothing can read an empty log left behind by a command that never started.
    unlinkQuietly(logPath);
    throw spawnRefusal(shell.shell, Buffer.byteLength(shellArg, "utf8"), error);
  }

  const job: BgJob = {
    id,
    command,
    cwd,
    // No placeholder for a spawn that produced no process: see the field's comment.
    pid: proc.pid,
    logPath,
    metaPath,
    startedAt: Date.now(),
    status: "running",
    exitCode: null,
    signal: null,
    adopted: false,
    backgrounded,
    proc,
  };
  getDone(job);

  proc.on("exit", (code, signal) => markDone(job, code, signal));
  proc.on("error", (err) => {
    const detail = err instanceof Error ? err.message : String(err);
    job.startFailure ??= detail;
    appendToLog(job.logPath, `\n[bg-tasks] failed to start command with ${shell.shell}: ${detail}`);
    markDone(job, 127, null);
  });

  // A spawn that produced no process is not a job: nothing is running, there is no pid to report, no group to
  // stop, and nothing for a later runtime to adopt. So it enters no registry, gets no sidecar, and is not
  // announced to a wait — the `error` event that carries the reason is what ends it, and the caller answers
  // with it: the foreground caller as a command that exited 127 with the reason in its output, the background
  // caller as a failure naming the reason where the task ID would have been.
  if (job.pid === undefined) {
    if (backgrounded) proc.unref();
    return job;
  }

  jobs.set(id, job);
  writeMeta(job);
  enforceRegistryCap();

  if (backgrounded) {
    proc.unref();
    announceBackground(job);
  }

  return job;
}

/**
 * A foreground job that ran out of its timeout becomes a background task: its output stays in the
 * log, its handle stops holding the event loop, and its sidecar now says what the job really is, so
 * a reload re-adopts it. The caller's abort listener is removed by the caller that owned it: an
 * abort later in the same run must not kill a task that was deliberately left running.
 */
function releaseToBackground(job: BgJob): void {
  job.backgrounded = true;
  job.proc?.unref();
  writeMeta(job);
  announceBackground(job);
}

function announceBackground(job: BgJob): void {
  for (const listener of backgroundListeners) listener(job);
}

function appendToLog(path: string, text: string): void {
  try {
    const fd = openPrivate(path, "a");
    try {
      writeFileSync(fd, text, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    // Losing the note is not worth failing the tool call.
  }
}

function killJob(job: BgJob): void {
  const { pid } = job;
  job.killRequested = true;
  if (pid === undefined || pid <= 0) return;

  signalJobTree(pid, "SIGTERM");

  // Unref'd on purpose: whoever asked for this kill awaits it with a timer of their own that holds
  // the event loop, so the escalation must not be the last thing keeping the process alive.
  //
  // The job's own status is not enough to decide this: it is the status of the leader, and the leader is
  // one member of the group it leads. A task whose shell dies on SIGTERM while a worker it started
  // ignores SIGTERM is "killed" a moment later and the worker is still there, so the group gets the
  // escalation on its own account.
  setTimeout(() => {
    if (job.status === "running" || hasLeftoverGroup(job)) signalJobTree(pid, "SIGKILL");
  }, SIGTERM_GRACE_MS).unref?.();
}

/** Signal a running job's whole process group, falling back to its leader. */
function signalJobTree(pid: number, sig: NodeJS.Signals): void {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      // Ignore a missing taskkill.
    }
    return;
  }
  // The child is a process group leader, so signal the whole tree first.
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, sig);
      return;
    } catch {
      // Group may be gone while the leader lives on, or vice versa.
    }
  }
}

/**
 * Stop what a task's process group still holds once its leader is gone.
 *
 * A spawned shell leads a process group, so everything it starts — including a worker it forks and
 * leaves behind (`npm run dev &`, a forking dev server, `foo &`) — stays in that group after the
 * shell exits and the task is reported as completed. Nothing else holds a handle on those processes:
 * the only way to reach them is the group id, which is the shell's pid, and a task that "finished"
 * is otherwise free to outlive the stop request, the session and the runtime. The same is true a
 * hundred milliseconds into a stop of a *running* task, when its shell is the member that died first.
 *
 * A finished pid can be given to an unrelated process, and `kill(-pid)` would then hit whatever group
 * that process leads, so the group is only signalled while nothing is living at the pid at all. If
 * the task's shell were alive the task would not be finished; with nothing at the pid, that id either
 * still belongs to the task's own leftovers or is free, and signalling a free id is a no-op.
 */
async function stopLeftoverGroup(job: BgJob): Promise<boolean> {
  const { pid } = job;
  if (pid === undefined || !hasLeftoverGroup(job)) return false;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    return false;
  }

  const deadline = Date.now() + SIGTERM_GRACE_MS;
  while (processGroupExists(pid) && Date.now() < deadline) await unrefDelay(GROUP_POLL_MS);
  if (processGroupExists(pid) && !processAt(pid)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group went away between the check and the signal.
    }
    // A SIGKILLed process is out of the group once its parent reaps it, and these ones were orphaned, so
    // init does that. Give it a moment: whether the group is gone decides whether the record is still
    // needed, and a caller that waits for a stop wants to wait for the last signal it asked for.
    const reaped = Date.now() + GROUP_REAP_MS;
    while (processGroupExists(pid) && Date.now() < reaped) await unrefDelay(GROUP_POLL_MS);
  }

  // The record existed to name this group. With the group stopped, it is garbage: keeping it would make a
  // finished task look stoppable, or adoptable, forever — and would keep the job out of the registry cap.
  if (!processGroupExists(pid)) {
    unlinkQuietly(job.metaPath);
    job.groupRecord = false;
  }
  return true;
}

/**
 * Stop one job and whatever its group still holds; says whether a group had to be stopped.
 *
 * Two windows, not one. The first is the leader's SIGTERM grace, and it is what every wait for the job
 * resolves on. The second belongs to the group on its own account: a leader that dies on the first
 * SIGTERM ends the job while a member that ignores SIGTERM is still running in the group the leader led.
 * `killJob`'s escalation usually kills that group while the first window is still open, so the second is
 * only waited out when something is genuinely refusing to die.
 */
async function stopJobAndWait(job: BgJob): Promise<boolean> {
  if (job.status === "running") {
    killJob(job);
    const grace = sleep(SIGTERM_GRACE_MS + 1000);
    await Promise.race([getDone(job), grace.promise]);
    grace.cancel();
  }
  return stopLeftoverGroup(job);
}

/** Whether a finished job left processes behind in the group its shell led. */
function hasLeftoverGroup(job: BgJob): boolean {
  return job.status !== "running" && job.pid !== undefined && job.pid > 0 && !processAt(job.pid) && processGroupExists(job.pid);
}

/**
 * Whether some process is living at `pid`, an unreaped zombie included. Different from `isAlive()`,
 * which asks whether a *command* is still running.
 */
function processAt(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: a process we may not signal, but a process. Anything else cannot be answered, and an
    // unanswered question here is answered as "free", which is the direction that stops us signalling.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether a process group with id `pid` exists and may be signalled. */
function processGroupExists(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Keep a one-shot Pi alive while a public tool call is waiting for a stop.
 *
 * The polling inside `stopLeftoverGroup` is deliberately unref'd: a shutdown that stops waiting
 * must not be held open by an abandoned stop. The tool call itself still needs a ref'd handle,
 * though. Once a background shell exits, its unref'd child handle and these polling timers are
 * the only things left, and Node can exit with the tool result still pending. The interval is
 * cleared as soon as the operation returns, so a finished call does not keep the process open.
 */
async function withEventLoopKeepAlive<T>(operation: () => Promise<T>): Promise<T> {
  const keepAlive = setInterval(() => {}, 1000);
  try {
    return await operation();
  } finally {
    clearInterval(keepAlive);
  }
}

/** A timer that never holds the event loop: stopping must not be why a process stays alive. */
function unrefDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

// ── Re-adopting jobs after reload or session replacement ─────────────────────

/**
 * The process-table fields that matter, read from `/proc/<pid>/stat`. The format is
 * "pid (comm) state ppid …", and comm can contain spaces and parentheses, so the interesting
 * fields start after the last closing paren.
 *
 * Three outcomes, and the difference matters: the process exists and is readable, it is gone
 * ("absent"), or the question cannot be answered (not Linux, or a process we cannot read).
 */
function procStateAndParent(pid: number): { state: string; ppid: number } | "absent" | undefined {
  if (pid <= 0) return "absent";
  if (process.platform !== "linux") return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ppid = Number(fields[1]);
    return { state: fields[0] ?? "", ppid: Number.isFinite(ppid) ? ppid : Number.NaN };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : undefined;
  }
}

/**
 * A process signalled but not yet reaped is a zombie: it still answers signal 0, but its command is
 * over. Counting it as running pins an adopted job to "running" forever, and hid the cross-session
 * kill from the first version of the regression test.
 */
function isZombie(pid: number): boolean {
  const info = procStateAndParent(pid);
  return typeof info === "object" && info.state === "Z";
}

function isAlive(pid: number): boolean {
  return processAt(pid) && !isZombie(pid);
}

/** When the last full retention pass ran; 0 until one has. */
let lastPruneAt = 0;

/**
 * Retention while a session runs.
 *
 * A session that runs for days without reloading never reaches `adoptJobs()`, so retention that only
 * ran there would never run at all, and every truncated command leaves a full log behind. The cheap
 * part runs whenever a command ends — one directory listing; a full pass runs when that listing is
 * already at the retained-count cap, or when the session has gone a while without one. The dir only
 * grows when a command finishes, so that is the only moment a pass has anything to do.
 *
 * This is the same pass `adoptJobs()` runs, with the same protections: a job this runtime tracks as
 * running is never swept, and neither is anything another live runtime owns. Without them a
 * long-running task would lose its files to a later command, exactly as it would have at reload.
 */
function enforceRetention(): void {
  const since = Date.now() - lastPruneAt;
  if (lastPruneAt !== 0 && since < RETENTION_THROTTLE_MS) {
    let names: string[];
    try {
      names = readdirSync(LOG_DIR);
    } catch {
      return;
    }
    let logs = 0;
    for (const name of names) {
      if (name.startsWith("bg-") && name.endsWith(".log")) logs++;
    }
    if (logs < MAX_RETAINED_LOGS) return;
  }
  pruneRetention();
}

function pruneRetention(): void {
  lastPruneAt = Date.now();
  let names: string[];
  try {
    names = readdirSync(LOG_DIR);
  } catch {
    // No log dir, nothing to prune. Creating it here would put a directory back after whoever removed
    // it: a job that ends during teardown runs a pass, and the agent dir it writes into is gone.
    return;
  }

  const now = Date.now();
  const logs: { name: string; id: string; mtimeMs: number }[] = [];

  // Two classes of sidecar are off-limits to a prune. Jobs another live pi session owns, however old
  // their files look; and a record whose leader is gone but whose process group is not, which is not
  // stale — it is the only handle left on processes this runtime, or the one before it, still has to
  // stop. Both are protected until the process or the group is gone, and then go by the age and count
  // rules like any other file.
  const protectedIds = new Set<string>();
  for (const name of names) {
    if (!name.endsWith(META_SUFFIX)) continue;
    const id = name.slice(0, -META_SUFFIX.length);
    if (!id.startsWith("bg-")) continue;
    const meta = readMeta(join(LOG_DIR, name));
    if (isOwnedByAnotherSession(meta)) {
      protectedIds.add(id);
      continue;
    }
    const pid = typeof meta?.pid === "number" ? meta.pid : Number.NaN;
    if (Number.isFinite(pid) && !processAt(pid) && processGroupExists(pid)) protectedIds.add(id);
  }

  for (const name of names) {
    const path = join(LOG_DIR, name);
    let stat: Stats;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }

    // A write interrupted by a crash leaves `<id>.json.tmp` behind. Nothing reads a temp, so nothing else
    // would ever remove one: it is tightened here and ages out. A live runtime's own temp is only ever
    // there for the moment a write and its rename take, so anything older than that is nobody's.
    if (name.endsWith(TEMP_SUFFIX)) {
      if (!name.startsWith("bg-")) continue;
      tightenPrivate(path);
      if (now - stat.mtimeMs > TEMP_FILE_MAX_AGE_MS) unlinkQuietly(path);
      continue;
    }

    const id = name.endsWith(".log") ? name.slice(0, -4) : name.endsWith(META_SUFFIX) ? name.slice(0, -META_SUFFIX.length) : undefined;
    if (!id?.startsWith("bg-")) continue;

    // Files written before logs and sidecars were private are tightened here, so an install that
    // predates the modes stops leaking as soon as anything runs a command. Tightening is not
    // reaching into anyone's data: it only ever takes permissions away.
    tightenPrivate(path);

    // Never touch files that belong to a job this runtime is still tracking, or to one another
    // session is still running, or to a task whose group is still waiting to be stopped.
    const tracked = jobs.get(id);
    if (tracked?.status === "running" || protectedIds.has(id)) continue;

    if (now - stat.mtimeMs > RETENTION_MS) {
      unlinkQuietly(path);
      continue;
    }
    if (name.endsWith(".log")) logs.push({ name, id, mtimeMs: stat.mtimeMs });
  }

  for (const entry of logs.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(MAX_RETAINED_LOGS)) {
    unlinkQuietly(join(LOG_DIR, entry.name));
    unlinkQuietly(metaPathFor(entry.id));
  }
}

let adoptedTimer: NodeJS.Timeout | undefined;

/** Adopted jobs have no child handle, so their end is detected by polling. */
function startAdoptedPoller(): void {
  if (adoptedTimer) return;

  adoptedTimer = setInterval(() => {
    let anyAdopted = false;
    for (const job of jobs.values()) {
      if (!job.adopted || job.status !== "running" || job.pid === undefined) continue;
      if (isAlive(job.pid)) {
        anyAdopted = true;
        continue;
      }
      markDone(job, null, null);
    }
    if (!anyAdopted) {
      clearInterval(adoptedTimer);
      adoptedTimer = undefined;
    }
  }, ADOPTED_POLL_MS);
  adoptedTimer.unref?.();
}

/**
 * Take over the jobs left behind by a previous runtime, then prune.
 *
 * Two kinds of record are taken over. A command whose process is still alive becomes a running task of
 * this session. A task whose shell is gone but whose process group is not becomes a hidden finished record
 * whose group this runtime now has to stop: its sidecar was kept for exactly that, and without the record
 * the worker a daemonised task forked would be nobody's after a reload.
 *
 * The order is the point. At session_start this runtime's registry is still empty, so a prune that
 * ran first would see a long-quiet command's files as belonging to nothing and sweep its sidecar;
 * adoption then finds nothing to adopt, and the command this session has just become responsible for
 * is invisible to bg_wait, unstoppable by bg_stop, still writing to a log that is gone, and not
 * signalled at shutdown. Adopting first registers the job as running and rewrites its sidecar, which
 * is exactly what the prune's own protections cover.
 */
function adoptJobs(): void {
  ensureLogDir();

  let names: string[];
  try {
    names = readdirSync(LOG_DIR);
  } catch {
    return;
  }

  for (const name of names) {
    if (!name.endsWith(META_SUFFIX)) continue;
    const id = name.slice(0, -META_SUFFIX.length);
    if (!id.startsWith("bg-") || jobs.has(id)) continue;

    const metaPath = join(LOG_DIR, name);
    const meta = readMeta(metaPath);
    // A record that cannot be read — not valid JSON, or valid JSON that is not an object — is a record that
    // cannot be judged: without the parsed `ownerPid` there is no ownership question to ask, and this may be
    // another live session's only record of a command it is waiting on. Deleting it is the destructive guess
    // — it leaves a running command with nothing to adopt it at the next reload, nothing to protect its log,
    // and nothing to stop it. Writes are atomic, so an unreadable sidecar is an old install's or one a crash
    // interrupted, and retention's age and count rules collect garbage without anyone having to guess about it.
    if (!meta) continue;

    // Another live pi process owns this command and will report and stop it itself. Adopting it
    // here would mean this session's shutdown kills a command a different session is waiting on —
    // which is exactly what a nested pi (print mode, RPC mode, or the subagent tool) used to do to
    // its parent. Ownership comes from ownerPid, or, for a sidecar written before that field
    // existed, from the process table. A command whose owner has died is fair game: taking it over
    // is how a dev server left behind by a crashed session can still be stopped.
    if (isOwnedByAnotherSession(meta)) continue;

    const pid = typeof meta.pid === "number" ? meta.pid : Number.NaN;
    // Deleting a record is only safe once the reader can answer the question the record exists to answer:
    // is this command over, and did it leave a process group that someone has to stop? That needs a usable
    // pid. A record that reads as an object but whose pid is missing or is not a number — a writer older or
    // newer than this one, a file edited by hand — is not answered "nothing to stop", it is left alone, by
    // the same rule as the unreadable one above. This is the same mistake one type error away: a reader that
    // cannot recognise a record removes it.
    if (!Number.isFinite(pid)) continue;
    const logPath = typeof meta.logPath === "string" ? meta.logPath : logPathFor(id);
    const jobFields = {
      id,
      command: typeof meta.command === "string" ? meta.command : "(command unknown)",
      cwd: typeof meta.cwd === "string" ? meta.cwd : process.cwd(),
      pid,
      logPath,
      metaPath,
      startedAt: typeof meta.startedAt === "number" ? meta.startedAt : Date.now(),
      adopted: true,
    };

    if (isAlive(pid)) {
      const job: BgJob = {
        ...jobFields,
        status: "running",
        exitCode: null,
        signal: null,
        // Nothing is awaiting an adopted job, so by definition it is a background task.
        backgrounded: true,
      };
      jobs.set(id, job);
      getDone(job);
      // Claim the sidecar, so a later reload of this process finds the job again.
      writeMeta(job);
      continue;
    }

    // The leader is gone, but the processes it left in its own process group are not, and this sidecar is
    // the only record of the group id. Adopt the record without adopting a task: the task is over, and
    // what is inherited is the obligation to stop the group, which `killAllJobs` and `bg_stop` then do
    // with the same leftover-group code as for their own finished jobs. It is not reported as running, and
    // the record goes away as soon as the group does — by a stop, by a retention pass, or here.
    if (processGroupExists(pid) && !processAt(pid)) {
      const exitCode = typeof meta.exitCode === "number" ? meta.exitCode : null;
      const signal = typeof meta.signal === "string" ? (meta.signal as NodeJS.Signals) : null;
      const job: BgJob = {
        ...jobFields,
        status: finishedStatus(exitCode, signal, false),
        exitCode,
        signal,
        finishedAt: typeof meta.finishedAt === "number" ? meta.finishedAt : undefined,
        backgrounded: meta.backgrounded === true,
        // A sidecar left by another runtime is history, not a new session's task to list. Keep the
        // record only for the live process group it names.
        hiddenFromListing: true,
        // The obligation itself, and the reason this entry is not evictable under registry pressure.
        groupRecord: true,
      };
      jobs.set(id, job);
      // Claim it: with the previous runtime gone, this one is the only one that will stop the group.
      writeMeta(job);
      continue;
    }

    unlinkQuietly(metaPath);
  }

  enforceRegistryCap();
  if ([...jobs.values()].some((job) => job.adopted && job.status === "running")) startAdoptedPoller();

  pruneRetention();
}

// ── Reading output ───────────────────────────────────────────────────────────

/**
 * Decode a byte window that may begin or end in the middle of a character, and show neither half.
 *
 * A window cut out of the middle of a log starts wherever the file size makes it start and ends wherever the
 * read stopped. Half a codepoint decodes as U+FFFD, and at the start of a window that character is the first
 * thing a model is shown. A continuation byte (`10xxxxxx`) at the start is the tail of a character that began
 * before the window; a lead byte whose continuation bytes fall past the end is the head of one that ends after
 * it. Only one sequence can straddle either edge, so trimming those is enough — bytes the file itself got
 * wrong are the command's business, not something this function invents.
 */
function decodeByteWindow(window: Buffer): string {
  let start = 0;
  while (start < window.length && (window[start]! & 0xc0) === 0x80) start++;

  let end = window.length;
  // The only sequence that can straddle the end begins in the last three bytes. Scan back from the end over
  // continuation bytes to the lead byte of the final sequence, and drop it if its own length does not fit.
  for (let i = window.length - 1; i >= Math.max(start, window.length - 3); i--) {
    const byte = window[i]!;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte < 0x80 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
    if (i + length > window.length) end = i;
    break;
  }

  return window.subarray(start, end).toString("utf8");
}

interface LogTail {
  text: string;
  /** The bytes of the file this window covers, which is what the preview label counts. */
  bytes: number;
}

/** The last bytes of a log, as a window that never cuts a character in half. */
function readTail(path: string, maxBytes: number): LogTail {
  try {
    const size = statSync(path).size;
    if (size === 0) return { text: "", bytes: 0 };
    const bytesToRead = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(bytesToRead);
    const fd = openSync(path, "r");
    try {
      // Re-check the size: the file may have grown between stat and read.
      const currentSize = statSync(path).size;
      const pos = Math.max(0, currentSize - bytesToRead);
      const bytesRead = readSync(fd, buffer, 0, bytesToRead, pos);
      return { text: decodeByteWindow(buffer.subarray(0, bytesRead)), bytes: bytesRead };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { text: "", bytes: 0 };
  }
}

interface LogWindow {
  content: string;
  size: number;
  /** True when only the tail of a large log could be read. */
  windowed: boolean;
}

function readLogWindow(path: string): LogWindow {
  try {
    const size = statSync(path).size;
    if (size === 0) return { content: "", size: 0, windowed: false };
    if (size <= WHOLE_FILE_READ_CAP) {
      return { content: readFileSync(path, "utf8"), size, windowed: false };
    }

    const buffer = Buffer.alloc(WHOLE_FILE_READ_CAP);
    const fd = openSync(path, "r");
    try {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
      // The window itself never starts mid-character, so what is left to drop is the partial first line.
      const content = decodeByteWindow(buffer.subarray(0, bytesRead)).replace(/^[^\n]*\n/, "");
      return { content, size, windowed: true };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { content: "", size: 0, windowed: false };
  }
}

function lastLineBytes(content: string): number {
  const end = content.endsWith("\n") ? content.length - 1 : content.length;
  const start = content.lastIndexOf("\n", Math.max(0, end - 1)) + 1;
  return Buffer.byteLength(content.slice(start, end), "utf8");
}

/** Model-facing rendering of a finished job's log, with pi's own limits. */
function formatLog(job: BgJob): { text: string; truncation?: TruncationResult; fullOutputPath?: string } {
  const { content, size, windowed } = readLogWindow(job.logPath);
  if (!content.trim()) return { text: "" };

  const truncation = truncateTail(content, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });

  if (windowed) {
    return {
      text: `${truncation.content}\n\n[Showing the last ${formatSize(truncation.outputBytes)} of ${formatSize(size)} of output. Full output: ${job.logPath}]`,
      fullOutputPath: job.logPath,
    };
  }

  if (!truncation.truncated) return { text: truncation.content };

  const startLine = truncation.totalLines - truncation.outputLines + 1;
  const endLine = truncation.totalLines;
  let note: string;
  if (truncation.lastLinePartial) {
    note = `Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${formatSize(lastLineBytes(content))}). Full output: ${job.logPath}`;
  } else if (truncation.truncatedBy === "lines") {
    note = `Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. Full output: ${job.logPath}`;
  } else {
    note = `Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Full output: ${job.logPath}`;
  }

  return {
    text: `${truncation.content}\n\n[${note}]`,
    truncation,
    fullOutputPath: job.logPath,
  };
}

function readStructuredOutput(path: string): { content: string; truncated: boolean } {
  try {
    const size = statSync(path).size;
    if (size <= STRUCTURED_OUTPUT_MAX_BYTES) return { content: readFileSync(path, "utf8"), truncated: false };

    // Same as the built-in tool: the script-facing output starts at the beginning.
    const buffer = Buffer.alloc(STRUCTURED_OUTPUT_MAX_BYTES);
    const fd = openSync(path, "r");
    try {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
      // The cut is at the end of a window here, so it is the trailing half of a character to trim.
      return { content: decodeByteWindow(buffer.subarray(0, bytesRead)), truncated: true };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { content: "", truncated: false };
  }
}

/** Exit code to report, turning signal terminations into 128 + signal number. */
function exitCodeOf(job: BgJob): number {
  if (job.exitCode !== null) return job.exitCode;
  if (job.signal) return 128 + (osConstants.signals[job.signal as keyof typeof osConstants.signals] ?? 0);
  return 1;
}

function appendStatus(text: string, status: string): string {
  return text ? `${text}\n\n${status}` : status;
}

function wallSeconds(job: BgJob): number {
  const end = job.finishedAt ?? Date.now();
  return Math.round((end - job.startedAt) / 100) / 10;
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${String(Math.round(seconds % 60)).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3600)}h${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}m`;
}

function oversizedNote(job: BgJob): string {
  const size = logSize(job.logPath);
  return size > LARGE_LOG_WARN_BYTES
    ? `\nWarning: ${job.logPath} is already ${formatSize(size)}. Consider limiting the command's output.`
    : "";
}

// ── Counting and listing background tasks ─────────────────────────────────────

interface OutputCounts {
  bytes: number;
  chars: number;
  lines: number;
  /** True when the scan stopped at the cap, so chars and lines are lower bounds. */
  partial: boolean;
}

/**
 * Count a log in bounded chunks: the file may be megabytes long and is still being written while the
 * task runs. Newlines are counted on the raw bytes, which is exact for UTF-8 (0x0A never appears
 * inside a multi-byte sequence); characters are counted on the decoded text, so a split codepoint at
 * a chunk boundary is not miscounted.
 */
function scanOutputCounts(path: string, size: number): OutputCounts {
  if (size === 0) return { bytes: 0, chars: 0, lines: 0, partial: false };

  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.allocUnsafe(COUNT_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let scanned = 0;
    let lines = 0;
    let chars = 0;
    let endsWithNewline = false;

    while (scanned < size && scanned < COUNT_SCAN_CAP_BYTES) {
      const want = Math.min(buffer.length, size - scanned, COUNT_SCAN_CAP_BYTES - scanned);
      const bytesRead = readSync(fd, buffer, 0, want, scanned);
      if (bytesRead === 0) break;
      chars += decoder.write(buffer.subarray(0, bytesRead)).length;
      for (let i = 0; i < bytesRead; i++) {
        if (buffer[i] === 0x0a) lines++;
      }
      endsWithNewline = buffer[bytesRead - 1] === 0x0a;
      scanned += bytesRead;
    }
    chars += decoder.end().length;
    // Pi counts a final line that has no trailing newline; a capped scan counts its last fragment too.
    if (!endsWithNewline) lines++;

    return { bytes: size, chars, lines, partial: scanned < size };
  } catch {
    return { bytes: size, chars: 0, lines: 0, partial: false };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Counts of a job's log, re-scanned only when the file changed. */
function outputCounts(job: BgJob): OutputCounts {
  let stat: Stats;
  try {
    stat = statSync(job.logPath);
  } catch {
    return { bytes: 0, chars: 0, lines: 0, partial: false };
  }

  const cached = job.counts;
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.value;

  const value = scanOutputCounts(job.logPath, stat.size);
  job.counts = { size: stat.size, mtimeMs: stat.mtimeMs, value };
  return value;
}

/** One background task, as bg_wait reports it. */
interface TaskInfo {
  id: string;
  status: BgStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Absent for a task that never had a process; every listed task of this runtime has one. */
  pid?: number;
  command: string;
  runtimeSeconds: number;
  logPath: string;
  logExists: boolean;
  bytes: number;
  chars: number;
  lines: number;
  countsPartial: boolean;
  adopted: boolean;
}

function taskInfo(job: BgJob): TaskInfo {
  const counts = outputCounts(job);
  return {
    id: job.id,
    status: job.status,
    exitCode: job.exitCode,
    signal: job.signal,
    pid: job.pid,
    command: job.command,
    runtimeSeconds: wallSeconds(job),
    logPath: job.logPath,
    logExists: existsSync(job.logPath),
    bytes: counts.bytes,
    chars: counts.chars,
    lines: counts.lines,
    countsPartial: counts.partial,
    adopted: job.adopted,
  };
}

/** Background tasks not hidden from bg_wait, running ones first. */
function backgroundTasks(): TaskInfo[] {
  return [...jobs.values()]
    .filter((job) => job.backgrounded && !job.hiddenFromListing)
    .sort((a, b) => {
      const aRunning = a.status === "running";
      const bRunning = b.status === "running";
      if (aRunning !== bRunning) return aRunning ? -1 : 1;
      return a.startedAt - b.startedAt;
    })
    .map(taskInfo);
}

function statusColumn(info: TaskInfo): string {
  if (info.status === "running") return `running (pid ${info.pid ?? "unknown"}${info.adopted ? ", adopted" : ""})`;
  const code = info.exitCode !== null ? `exit ${info.exitCode}` : info.signal ? `signal ${info.signal}` : "code unknown";
  return `${info.status} (${code})`;
}

function truncateOneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/** One pair of lines per task: the facts, then the command that produced them. */
function taskListing(infos: TaskInfo[]): string[] {
  const rows = infos.map((info) => {
    const bound = info.countsPartial ? ">=" : "";
    return {
      command: truncateOneLine(info.command, LISTING_COMMAND_CHARS),
      cells: [
        info.id,
        statusColumn(info),
        formatDuration(info.runtimeSeconds),
        `${bound}${info.lines} lines`,
        `${bound}${info.chars} chars`,
        info.logExists ? info.logPath : `(no log: ${info.logPath})`,
      ],
    };
  });

  // Pad every column except the last, where the path reads better unbroken. A loop, not a spread: the row
  // count is bounded by the listing caps, but not by anything that wants a stack frame per row.
  const widths = rows[0]!.cells.map((_, column) => {
    let width = 0;
    for (const row of rows) width = Math.max(width, row.cells[column]!.length);
    return width;
  });
  const lines: string[] = [];
  for (const row of rows) {
    lines.push(
      row.cells
        .map((cell, column) => (column < row.cells.length - 1 ? cell.padEnd(widths[column]!) : cell))
        .join("  ")
        .trimEnd(),
    );
    if (row.command) lines.push(`  $ ${row.command}`);
  }
  return lines;
}

/** The section bg_wait appends to whatever it was waiting for. */
function taskSection(infos: TaskInfo[]): string[] {
  if (infos.length === 0) return [];

  // `backgroundTasks()` puts the running ones first, so the two groups are contiguous. Running tasks are
  // what the model has to act on, so they get a generous bound; finished tasks in this snapshot are consumed
  // after the result and get a smaller bound. The sentence below counts each kind that was left out — a note
  // about "older finished tasks" next to a table that dropped running ones is not just incomplete, it is wrong.
  const runningInfos = infos.filter((info) => info.status === "running");
  const finishedInfos = infos.filter((info) => info.status !== "running");
  // Of each kind the newest are kept, and the rows stay in chronological order, so what a cap drops is always
  // the oldest of that kind and the sentence under the table says so for both. The two kinds are capped the
  // same way on purpose: the tasks a model just started are the ones it has no other way to ask about, and a
  // running task has no log-only history behind it — its row is where its ID is. What a truncated table costs
  // is the old news at the top, never the new news at the bottom.
  const keptRunning = runningInfos.slice(-LISTING_MAX_RUNNING_TASKS);
  const keptFinished = finishedInfos.slice(-LISTING_MAX_FINISHED_TASKS);
  const droppedRunning = runningInfos.length - LISTING_MAX_RUNNING_TASKS;
  const droppedFinished = finishedInfos.length - LISTING_MAX_FINISHED_TASKS;
  const omitted: string[] = [];
  if (droppedRunning > 0) omitted.push(`${droppedRunning} running task${droppedRunning === 1 ? "" : "s"}`);
  if (droppedFinished > 0) omitted.push(`${droppedFinished} older finished task${droppedFinished === 1 ? "" : "s"}`);

  return [
    "",
    `Background tasks in this session (${infos.length} tracked, ${runningInfos.length} running):`,
    "",
    ...taskListing([...keptRunning, ...keptFinished]),
    ...(omitted.length > 0 ? ["", `(${omitted.join(" and ")} not listed; their logs are in ${LOG_DIR})`] : []),
  ];
}

// ── Foreground execution with auto-backgrounding ─────────────────────────────

function startOutputPolling(job: BgJob, onUpdate: AgentToolUpdateCallback<BgToolDetails> | undefined): () => void {
  if (!onUpdate) return () => {};

  let lastText = "";
  const timer = setInterval(() => {
    if (job.status !== "running") return;
    const { text } = readTail(job.logPath, PARTIAL_PREVIEW_BYTES);
    if (text === lastText) return;
    lastText = text;
    onUpdate({ content: [{ type: "text", text }], details: { id: job.id, status: "running", logPath: job.logPath } });
  }, OUTPUT_POLL_MS);
  timer.unref?.();

  return () => clearInterval(timer);
}

/** The pid a task was started with, for the model-facing line: only a process the OS actually made. */
function pidNote(job: BgJob): string {
  return job.pid === undefined ? "" : ` (pid ${job.pid})`;
}

/**
 * The result for a command that is still running and is now a background task. Whatever the command
 * printed so far is already in the log; say what is not there rather than leaving the model to guess.
 */
function backgroundResult(job: BgJob, reason: string | undefined): BgResult {
  // The preview is trimmed for display, but the label counts the window of the file it was taken from, not
  // the text that ends up on screen.
  const tail = readTail(job.logPath, PARTIAL_PREVIEW_BYTES);
  const preview = tail.text.trimEnd();
  const size = logSize(job.logPath);
  const previewLabel = size > tail.bytes ? `Preview (last ${formatSize(tail.bytes)} of ${formatSize(size)}):` : "Preview:";

  return {
    content: [
      {
        type: "text",
        text: [
          reason
            ? `Command ${reason} with ID: ${job.id}${pidNote(job)}.`
            : `Command running in background with ID: ${job.id}${pidNote(job)}.`,
          `Output is being written to: ${job.logPath}`,
          "",
          ...(preview ? [previewLabel, preview] : ["(no output yet)"]),
          "",
          "Read the log file to inspect output, bg_wait to wait for it to finish, bg_stop to kill it.",
          oversizedNote(job),
        ]
          .filter((line) => line !== undefined)
          .join("\n"),
      } as TextContent,
    ],
    details: { id: job.id, status: job.status, pid: job.pid, logPath: job.logPath },
  };
}

function finishedResult(job: BgJob, aborted: boolean): BgResult {
  const exitCode = exitCodeOf(job);
  const { text, truncation, fullOutputPath } = formatLog(job);

  let statusText = text;
  const failure = aborted
    ? "Command aborted"
    : job.status === "killed"
      ? `Command terminated by signal ${job.signal}`
      : exitCode !== 0
        ? `Command exited with code ${exitCode}`
        : undefined;
  if (failure) statusText = appendStatus(statusText, failure);
  if (!statusText) statusText = "(no output)";

  // Match the built-in tool: the temp log is kept only when output was truncated.
  const kept = Boolean(fullOutputPath);
  if (!kept) {
    unlinkQuietly(job.logPath);
    // The sidecar is the record of a live command, except for a task whose process group is still there
    // to be stopped: that record has to outlive this runtime.
    releaseJobRecord(job);
  }

  const full = kept ? readStructuredOutput(job.logPath) : { content: text, truncated: false };

  return {
    content: [{ type: "text", text: statusText } as TextContent],
    details: {
      id: job.id,
      status: job.status,
      exitCode,
      ...(kept ? { logPath: job.logPath, fullOutputPath } : {}),
      ...(truncation ? { truncation } : {}),
    },
    structuredContent: {
      output: full.content,
      truncated: full.truncated,
      ...(full.truncated && fullOutputPath ? { full_output_path: fullOutputPath } : {}),
      exit_code: exitCode,
      wall_time_seconds: wallSeconds(job),
    },
    ...(failure ? { isError: true } : {}),
  };
}

async function runWithTimeout(
  command: string,
  cwd: string,
  timeoutSec: number,
  signal: AbortSignal | undefined,
  onUpdate: AgentToolUpdateCallback<BgToolDetails> | undefined,
  ctx: ExtensionToolContext | undefined,
): Promise<BgResult> {
  const job = spawnJob(command, cwd, ctx, false);
  const stopPolling = startOutputPolling(job, onUpdate);

  // Pi gives one signal to every tool call in a run, so every listener installed here is removed
  // again in the finally: a command that was deliberately released to the background must survive an
  // abort that arrives later in the same run, and long runs must not pile listeners onto one signal.
  const stopKillOnAbort = onAbort(signal, () => killJob(job));
  const timer = sleep(Math.max(0, timeoutSec) * 1000);
  const aborting = abortWatch(signal);

  try {
    const settled = await Promise.race([
      getDone(job).then(() => "done" as const),
      timer.promise.then(() => "timeout" as const),
      aborting.promise,
    ]);

    // An abort starts a kill; give the grace window room to land before deciding.
    if (job.status === "running" && settled !== "timeout") {
      const grace = sleep(SIGTERM_GRACE_MS + 1000);
      await Promise.race([getDone(job), grace.promise]);
      grace.cancel();
    }

    // A spawn that produced no process is not a task to move to the background, however quickly the timeout
    // came due: wait for the `error` event that ends the job, and report the failure as the finished command
    // it is, with the reason in its output.
    if (job.status === "running" && job.pid === undefined) await spawnFailureReason(job);

    if (job.status === "running") {
      releaseToBackground(job);
      const reason = signal?.aborted
        ? "did not stop after an abort and is still running"
        : `timed out after ${timeoutSec}s and moved to background`;
      return backgroundResult(job, reason);
    }

    // The leader's death ends the run, but a kill that was asked for is not over: if the leader died on
    // the SIGTERM while something it started in the same process group ignores it, that is still the
    // abort's to stop.
    if (job.killRequested) await withEventLoopKeepAlive(() => stopLeftoverGroup(job));

    return finishedResult(job, signal?.aborted === true);
  } finally {
    stopPolling();
    timer.cancel();
    aborting.off();
    stopKillOnAbort();
  }
}

/**
 * Bounded wait helper. Its timer is ref'd on purpose: a tool call that is being awaited must keep
 * the event loop alive, otherwise a print/run-mode process can exit while the tool is still waiting.
 * A caller that stops waiting early has to `cancel()`, or a finished tool call keeps holding the
 * process open for the rest of its timeout.
 */
interface Sleeper {
  promise: Promise<void>;
  cancel(): void;
}

function sleep(ms: number): Sleeper {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return {
    promise,
    cancel() {
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}

/**
 * Attach an abort handler and return its remover.
 *
 * Handlers that are never removed are both a leak and a correctness hazard here: the signal belongs
 * to the whole run, so an abort handler left behind by a call that backgrounded its command would
 * kill that command when the user aborts something else later in the same run.
 */
function onAbort(signal: AbortSignal | undefined, handler: () => void): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    handler();
    return () => {};
  }
  signal.addEventListener("abort", handler, { once: true });
  return () => signal.removeEventListener("abort", handler);
}

/** Resolve to "aborted" when the signal aborts; `off` removes the listener again. */
function abortWatch(signal: AbortSignal | undefined): { promise: Promise<"aborted">; off: () => void } {
  let off = () => {};
  const promise = new Promise<"aborted">((resolve) => {
    off = onAbort(signal, () => resolve("aborted"));
  });
  return { promise, off };
}

// ── Background spawn ─────────────────────────────────────────────────────────

/**
 * A command started with `timeout: 0`: the answer is the task, not its output, so it says what is not there.
 *
 * A spawn that produced no process is not a task. No ID, no pid, no row in any listing, and nothing in the log
 * directory: the reason the exec failed is what the model needs, and it goes where the task ID would have been.
 */
async function spawnBackground(command: string, cwd: string, ctx: ExtensionToolContext | undefined): Promise<BgResult> {
  const job = spawnJob(command, cwd, ctx, true);
  if (job.pid !== undefined) return backgroundResult(job, undefined);

  const reason = await spawnFailureReason(job);
  // The only thing the log holds is the note the job's own `error` handler wrote, and that note is now in the
  // answer. A command that never started leaves no file behind.
  unlinkQuietly(job.logPath);
  return refusal(
    `Command failed to start: ${reason}\n` +
      "Nothing was started, so there is no task to wait for or stop. The shell it would have run under cannot " +
      "be exec'd: it is not on the command's PATH, or its `#!` interpreter is missing.",
  );
}

// ── Bash tool override ───────────────────────────────────────────────────────

const bashSchema = Type.Object({
  command: Type.String({ description: "Shell command to execute" }),
  timeout: Type.Optional(
    Type.Number({
      description: `Timeout in seconds before auto-backgrounding (default: ${DEFAULT_TIMEOUT_SEC}). Set to 0 to run in background immediately.`,
    }),
  ),
  blocking: Type.Optional(
    Type.Boolean({
      description:
        "If true (default), the command executes synchronously, one at a time, waiting for any previous blocking command to finish. If false, the command is spawned immediately and may run concurrently with other commands.",
    }),
  ),
});

function resolveTimeout(timeout: number | undefined): number {
  if (timeout === undefined) return DEFAULT_TIMEOUT_SEC;
  if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 0 || timeout > MAX_TIMEOUT_SEC) {
    throw new Error(`Invalid timeout: use a finite number of seconds between 0 and ${MAX_TIMEOUT_SEC}`);
  }
  return timeout;
}

const BASH_PROMPT_GUIDELINES = [
  "Use timeout: 0 when a command is expected to run for a long time (dev servers, watchers, long builds).",
  "After starting a background command, do NOT wait on it — continue with other work.",
  "Read a task's output with the Read tool on the log file path returned in the result.",
  "bg_stop kills a task; bg_wait waits for any task to finish and lists the current background tasks with their status, run time, output size, and log path. Finished tasks are listed once.",
  "You can inspect PI_* environment variables for current model and session details.",
];

/**
 * Every way the bash tool refuses a call rather than making a task: one sentence the model can act on, no
 * task, no exit code. The environment questions all answer this way — the working directory, a configured
 * shell, the log directory, and a command that cannot be handed to a shell at all — because what `pi` shows
 * for a thrown error is the message alone, with no `details` and no `structuredContent` next to it. What keeps
 * throwing is a call that makes no sense: an empty `command`, an out-of-range `timeout`.
 */
function refusal(text: string): BgResult {
  return { content: [{ type: "text", text } as TextContent], details: {}, isError: true };
}

/**
 * What is wrong with the working directory, if anything. Pi checks this before spawning for the same
 * reason: a missing directory makes `spawn` fail with ENOENT, and the model reads that as the shell
 * being missing. Working directories do get deleted — by the command before this one.
 */
function missingWorkingDirectory(cwd: string): string | undefined {
  let isDirectory: boolean;
  try {
    isDirectory = statSync(cwd).isDirectory();
  } catch {
    return `Working directory does not exist: ${cwd}\nCannot execute bash commands.`;
  }
  return isDirectory ? undefined : `Working directory is not a directory: ${cwd}\nCannot execute bash commands.`;
}

/**
 * What is wrong with the log directory, if anything.
 *
 * The third environment a command needs, and it gets the same treatment as the other two: a result naming
 * the thing a user can act on, not a thrown errno. `ensureLogDir()` swallows a failure to create the
 * directory on purpose, and what writes into it next is the log itself, so an un-writable directory ends the
 * call as `EACCES … '<log dir>/<id>.log'` out of the tool — a path that never existed, and never the
 * directory that is the problem. A plain file sitting where `<agent-dir>/bg-tasks` should be (an old
 * install, a stray `touch`, a half-finished `mv`) answers `ENOTDIR` the same way.
 *
 * Not cached, unlike the shell: unlike a setting, this can start working again inside a session — a
 * permission fixed, a file removed — and a runtime that refused once must recover.
 */
function unusableLogDir(): string | undefined {
  ensureLogDir();
  let stat: Stats;
  try {
    stat = statSync(LOG_DIR);
  } catch {
    return `Cannot create the log directory: ${LOG_DIR}\nCannot execute bash commands.`;
  }
  if (!stat.isDirectory()) return `Log directory is not a directory: ${LOG_DIR}\nCannot execute bash commands.`;
  // Execute as well as write: a directory without `X_OK` takes no entries, so it cannot open a file in itself.
  try {
    accessSync(LOG_DIR, fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    return `Log directory is not writable: ${LOG_DIR}\nCannot execute bash commands.`;
  }
  return undefined;
}

function registerBashOverride(pi: ExtensionAPI): void {
  const original = createBashToolDefinition(process.cwd());

  const execute = async (
    _toolCallId: string,
    params: BashParams,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<BgToolDetails> | undefined,
    ctx: ExtensionToolContext,
  ): Promise<BgResult> => {
    const { command, timeout, blocking } = params;
    const cwd = ctx.cwd || process.cwd();

    if (typeof command !== "string" || command.trim().length === 0) {
      throw new Error("Command is empty.");
    }

    const resolvedTimeout = resolveTimeout(timeout);

    const run = async (): Promise<BgResult> => {
      if (signal?.aborted) {
        return {
          content: [{ type: "text", text: "Command not started: the tool call was aborted." }],
          details: { status: "killed" },
          isError: true,
        };
      }

      // Pi's own tool checks the working directory before it spawns, and says so. Spawning into a
      // directory that is gone fails with ENOENT, which reads as "the shell failed to start", and the
      // model goes looking for a missing bash instead of a deleted directory.
      const missing = missingWorkingDirectory(cwd);
      if (missing) return refusal(missing);

      // Same for the shell itself: Pi's `getShellConfig` refuses a configured path it cannot run, naming
      // it. Left to `spawn`, a broken `shellPath` arrives as a command that exited 127, which reads like a
      // problem with the command, and every command the session runs would report that.
      const broken = resolveShell(cwd).brokenShellPath;
      if (broken) return refusal(`Custom shell path ${broken.reason}: ${broken.path}\nCannot execute bash commands.`);

      const logDir = unusableLogDir();
      if (logDir) return refusal(logDir);

      // The preconditions above are the ones this extension can ask about. What only `spawn` knows is that the
      // command is too big for one argument, or holds a NUL byte, and what only the open knows is that the log
      // dir changed since the check. Both throw before there is a process, so both are answered here, in the
      // same shape; anything else this throws is a bug or a malformed call, and stays a throw.
      try {
        if (resolvedTimeout === 0) return await spawnBackground(command, cwd, ctx);
        return await runWithTimeout(command, cwd, resolvedTimeout, signal, onUpdate, ctx);
      } catch (error) {
        if (error instanceof SpawnRefused) return refusal(error.message);
        throw error;
      }
    };

    // blocking is the default: commands that share mutable state run one at a time.
    return blocking === false ? run() : withBlockingLock(run);
  };

  const definition = {
    ...original,
    name: "bash",
    label: original.label ?? "bash",
    description:
      `Execute a bash command. Returns stdout and stderr, truncated to the last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB. ` +
      `After ${DEFAULT_TIMEOUT_SEC} seconds the command is moved to the background with a unique ID and output is saved to a log file.`,
    promptSnippet: original.promptSnippet ?? "Execute bash commands (ls, grep, find, etc.)",
    promptGuidelines: BASH_PROMPT_GUIDELINES,
    parameters: bashSchema,
    execute,
  } as unknown as AnyToolDefinition;

  pi.registerTool(definition);
}

// ── bg_stop tool ─────────────────────────────────────────────────────────────

function registerBgStop(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "bg_stop",
    label: "Background Task Stop",
    description:
      "Stop a background task: SIGTERM to its whole process group, then SIGKILL after a 5s grace window if it refuses " +
      "to exit. Anything the task left running in that group is stopped too. Returns the final status.",
    parameters: Type.Object({
      task_id: Type.String({ description: "Task ID (from bash timeout or background spawn)" }),
      reason: Type.Optional(Type.String({ description: "Why the task is being stopped" })),
    }),

    async execute(_toolCallId, params): Promise<BgResult> {
      const { task_id: taskId, reason } = params as { task_id: string; reason?: string };
      const job = jobs.get(taskId);
      if (!job) {
        throw new Error(
          `Unknown task: ${taskId}. The ID comes from the bash result details, and a task is no longer tracked once its log and sidecar have been pruned.`,
        );
      }

      if (job.status !== "running") {
        // The task is finished, but a shell that forked a worker and exited leaves that worker in the
        // task's own process group, and stopping what the task started is what was asked for.
        const stoppedGroup = await withEventLoopKeepAlive(() => stopLeftoverGroup(job));

        // A finished command's log is deleted unless its output was truncated, so only
        // point at the file when it is still there.
        const logExists = existsSync(job.logPath);
        return {
          content: [
            {
              type: "text",
              text:
                `Task ${job.id} is already ${describeJob(job, false)}.${reason ? ` Stop reason: ${reason}` : ""}` +
                groupNote(job, stoppedGroup) +
                (logExists ? `\nLog: ${job.logPath}` : ""),
            },
          ],
          details: { id: job.id, status: job.status, exitCode: job.exitCode, logPath: logExists ? job.logPath : undefined },
        };
      }

      // The wait is over when the leader is reaped, but the stop is not: a leader that dies on the first
      // SIGTERM while a worker it started ignores it leaves that worker in the group the leader led.
      const stoppedGroup = await withEventLoopKeepAlive(() => stopJobAndWait(job));

      return {
        content: [
          {
            type: "text",
            text:
              `Task ${job.id} ${job.status === "running" ? "is still shutting down" : `stopped (${job.status})`}.` +
              groupNote(job, stoppedGroup) +
              `\nLog: ${job.logPath}`,
          },
        ],
        details: { id: job.id, status: job.status, exitCode: job.exitCode, logPath: job.logPath },
      };
    },
  });
}

/** What a stop did to the processes a task left behind in its own process group. */
function groupNote(job: BgJob, stoppedGroup: boolean): string {
  return stoppedGroup ? `\nProcesses the task left in its process group (pgid ${job.pid}) were stopped too.` : "";
}

// ── bg_wait tool ─────────────────────────────────────────────────────────────

type WaitOutcome = "job" | "timeout" | "aborted" | "none";

/** Task fields in the shape a programmatic caller expects, matching the bash tool's snake_case. */
function structuredTask(info: TaskInfo) {
  return {
    id: info.id,
    status: info.status,
    // Only a pid the operating system handed out; `JsonValue` has no room for `undefined` either.
    ...(info.pid === undefined ? {} : { pid: info.pid }),
    exit_code: info.exitCode,
    signal: info.signal,
    command: info.command,
    runtime_seconds: info.runtimeSeconds,
    log_path: info.logPath,
    log_exists: info.logExists,
    bytes: info.bytes,
    chars: info.chars,
    lines: info.lines,
    counts_partial: info.countsPartial,
    adopted: info.adopted,
  };
}

/** Every bg_wait answer: one line about the wait, then the current task table. */
function waitResult(summary: string, outcome: WaitOutcome, finished: string[], timeoutSec?: number, isError = false): BgResult {
  const infos = backgroundTasks();
  // This result is the snapshot: mark every finished task it contains only after taking that
  // snapshot, so this call still reports it while the next call does not list it again.
  for (const info of infos) {
    if (info.status === "running") continue;
    const job = jobs.get(info.id);
    if (job) job.hiddenFromListing = true;
  }
  const running = infos.filter((info) => info.status === "running").map((info) => info.id);
  const timedOut = outcome === "timeout";

  return {
    content: [{ type: "text", text: [summary, ...taskSection(infos)].join("\n") } as TextContent],
    details: {
      running,
      finished,
      tasks: infos,
      ...(timedOut ? { timeout: timeoutSec } : {}),
    },
    structuredContent: {
      outcome,
      finished,
      running,
      ...(timedOut ? { timeout: timeoutSec } : {}),
      tasks: infos.map(structuredTask),
    },
    ...(isError ? { isError: true } : {}),
  };
}

function registerBgWait(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "bg_wait",
    label: "Background Task Wait",
    description:
      "Wait for ANY running background task to finish (like bash `wait -n`), then list the current background " +
      "task snapshot with status, run time, output lines and characters, exit code, and log path. Finished tasks " +
      "are listed once. Has a timeout (default 1 hour).",
    parameters: Type.Object({
      timeout: Type.Optional(Type.Number({ description: `Timeout in seconds (default: ${DEFAULT_BG_WAIT_TIMEOUT_SEC})` })),
    }),

    async execute(_toolCallId, params, signal): Promise<BgResult> {
      const { timeout } = params as { timeout?: number };
      const timeoutSec = timeout === undefined ? DEFAULT_BG_WAIT_TIMEOUT_SEC : resolveTimeout(timeout);

      // Watched tasks are tracked as they become background tasks, so a command backgrounded while
      // this call is already running is waited on too, and nothing that ends during the wait goes
      // unreported.
      const watched = new Map<string, BgJob>();
      let announce = (_job: BgJob) => {};
      const anyFinished = new Promise<"job">((resolve) => {
        announce = (job) => {
          watched.set(job.id, job);
          void getDone(job).then(() => resolve("job"));
        };
      });
      const listen = (job: BgJob) => {
        if (job.status === "running" && !job.hiddenFromListing) announce(job);
      };
      for (const job of jobs.values()) {
        if (job.backgrounded) listen(job);
      }

      if (watched.size === 0) {
        return waitResult("No background tasks are running.", "none", []);
      }
      backgroundListeners.add(listen);

      const timer = sleep(timeoutSec * 1000);
      const aborting = abortWatch(signal);

      let outcome: WaitOutcome;
      try {
        outcome = await Promise.race([anyFinished, timer.promise.then(() => "timeout" as const), aborting.promise]);
      } finally {
        backgroundListeners.delete(listen);
        timer.cancel();
        aborting.off();
      }

      // A concurrent wait may already have consumed this finished job while this call was pending.
      // Only the wait that reports it in its snapshot announces it, so the ID is not repeated.
      const finishedJobs = [...watched.values()].filter((job) => job.status !== "running" && !job.hiddenFromListing);
      const finished = finishedJobs.map((job) => job.id);
      const finishedNote =
        finishedJobs.length > 0
          ? `${finishedJobs.length} task(s) finished: ${finishedJobs.map((job) => describeJob(job)).join(", ")}`
          : "No task finished.";

      if (outcome === "timeout") {
        return waitResult(`Timeout reached (${timeoutSec} sec). ${finishedNote}`, outcome, finished, timeoutSec);
      }
      if (outcome === "aborted") {
        // Background jobs keep running; only the wait was cancelled.
        return waitResult(`Wait aborted; background tasks keep running. ${finishedNote}`, outcome, finished, undefined, true);
      }

      return waitResult(finishedNote, outcome, finished);
    },
  });
}

// ── Blocking mutex ───────────────────────────────────────────────────────────

let blockingLock: Promise<void> = Promise.resolve();

function withBlockingLock<T>(run: () => Promise<T>): Promise<T> {
  const next = blockingLock.then(run);
  // Advance the chain even when this call rejects, so later calls are never stuck.
  blockingLock = next.then(
    () => {},
    () => {},
  );
  return next;
}

// ── Session lifecycle ────────────────────────────────────────────────────────

async function killAllJobs(): Promise<void> {
  // Everything this runtime started that may still hold processes: a leader that is running, or a task
  // that finished while leaving a worker in its own process group. The second class is not running, but
  // this runtime started those processes — or inherited the record for them — and no other session is
  // going to stop them.
  const targets = [...jobs.values()].filter((job) => job.status === "running" || hasLeftoverGroup(job));
  if (targets.length === 0) return;

  // Every stop starts before any of them is awaited, so all the leaders are signalled up front and their
  // grace windows overlap. The cap is two windows, because a stop can need both: the leaders' SIGTERM
  // grace, then the group of a leader that died while a member of its group ignored the signal. killJob's
  // escalation usually kills that group inside the first window, so the second is only waited out when
  // something is genuinely refusing to die.
  const grace = sleep(2 * (SIGTERM_GRACE_MS + 1000));
  try {
    await Promise.race([Promise.all(targets.map((job) => stopJobAndWait(job))), grace.promise]);
  } finally {
    grace.cancel();
  }
}

function keepOnSessionReplacement(): boolean {
  return process.env.PI_BG_TASKS_KEEP_RUNNING !== "0";
}

/**
 * Finished tasks are session-local history. Forget them at a boundary, except when their process
 * group still has to be stopped: keep that record in the registry, but hide it so it cannot reappear
 * in the next session's bg_wait table. Also hide a running job whose process is already gone while
 * its exit event is pending. Logs are left to the retention policy.
 */
function clearFinishedJobs(): void {
  for (const [id, job] of [...jobs]) {
    if (job.status === "running") {
      // The process can be gone while its exit event is still queued. Hide it now, but leave the
      // event to record the real exit status and any leftover group; a genuinely live job survives.
      const exited = typeof job.proc?.exitCode === "number" || typeof job.proc?.signalCode === "string";
      if (exited || job.pid === undefined || !isAlive(job.pid)) job.hiddenFromListing = true;
      continue;
    }

    job.hiddenFromListing = true;
    if (hasLeftoverGroup(job)) {
      job.groupRecord = true;
      writeMeta(job);
      continue;
    }

    job.groupRecord = false;
    unlinkQuietly(job.metaPath);
    jobs.delete(id);
  }
}

function registerLifecycle(pi: ExtensionAPI): void {
  pi.on("session_start", () => {
    // A replacement can finish a job between the outgoing shutdown and this event. Discard all
    // finished history before re-adopting live jobs; adopted finished sidecars are hidden too.
    clearFinishedJobs();
    adoptJobs();
  });

  pi.on("session_shutdown", async (event) => {
    const killing = event.reason === "quit" || !keepOnSessionReplacement();
    if (killing) await killAllJobs();
    clearFinishedJobs();
    if (adoptedTimer) {
      clearInterval(adoptedTimer);
      adoptedTimer = undefined;
    }
  });
}

// ── Entry point ──────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI): void {
  registerBashOverride(pi);
  registerBgStop(pi);
  registerBgWait(pi);
  registerLifecycle(pi);
}
