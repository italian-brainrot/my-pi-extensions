/**
 * Shared test harness for loading an extension the way Pi loads it, without a model.
 *
 * `loadExtension` imports the package entry point with a recording `ExtensionAPI`, so tests
 * can assert what an extension registers and then call a registered tool's `execute` directly
 * with a hand-built `ExtensionToolContext`. Real processes, real files: only the model is absent.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition, UsageRecord } from "@earendil-works/pi-coding-agent";
import { EXTENSION_CONFIG_ENV_KEYS } from "./config-env.mjs";

export type ToolExecute = (
  toolCallId: string,
  params: any,
  signal: AbortSignal | undefined,
  onUpdate: ((partial: any) => void) | undefined,
  ctx: ExtensionToolContext,
) => Promise<any>;

export interface RecordedCall {
  prop: string;
  args: unknown[];
}

/** A command registered with `pi.registerCommand`. */
export interface RegisteredCommand {
  name: string;
  description?: string;
  handler: (args: string, ctx: any) => Promise<void> | void;
}

/** A message an extension sent back into the session with `pi.sendUserMessage`. */
export interface SentMessage {
  content: unknown;
  options?: unknown;
}

/** A TUI-only custom entry appended through `pi.appendEntry`. */
export interface AppendedEntry {
  customType: string;
  data: unknown;
}

export interface LoadedExtension {
  /** The recording stand-in handed to the extension factory. */
  api: ExtensionAPI;
  /** Tools the extension registered, by tool name. */
  tools: Map<string, ToolDefinition>;
  /** Commands the extension registered, by command name. */
  commands: Map<string, RegisteredCommand>;
  /** Messages the extension sent into the session through `pi.sendUserMessage`. */
  sent: SentMessage[];
  /** Custom entries appended through `pi.appendEntry`, in call order. */
  appendedEntries: AppendedEntry[];
  /** TUI renderers registered with `pi.registerEntryRenderer`, by custom type. */
  entryRenderers: Map<string, (entry: any, options: any, theme: any) => any>;
  /** Event handlers registered with `pi.on(event, handler)`. */
  handlers: Map<string, Array<(event: any, ctx: any) => unknown>>;
  /** Every `pi.*` member the extension touched, in order. Fails loudly for unknown members. */
  calls: RecordedCall[];
  /** Models the extension put on the session with `pi.setModel`, in order. */
  modelsSet: any[];
  /** What `pi.setModel` answers; `false` is the host refusing for lack of credentials. */
  modelSet: { ok: boolean };
  /** Thinking levels the extension set with `pi.setThinkingLevel`, in order. */
  thinkingLevelsSet: unknown[];
  /** Usage entries the extension recorded through `pi.appendUsage`. */
  usageRecords: UsageRecord[];
  agentDir: string;
  cwd: string;
  /** Run a registered tool's execute with a default context. */
  callTool(name: string, params: unknown, options?: CallOptions): Promise<any>;
  /** Run a registered command's handler with a hand-built command context. */
  runCommand(name: string, args?: string, context?: Partial<Record<string, unknown>>): Promise<void>;
  /** Build a tool context; every field is overridable per test. */
  makeContext(overrides?: Partial<Record<string, unknown>>): ExtensionToolContext;
  /** Deliver an event to every handler registered for its type, in registration order. */
  emit(event: { type: string; [key: string]: unknown }, ctx?: ExtensionToolContext): Promise<unknown[]>;
  dispose(): void;
}

export interface CallOptions {
  signal?: AbortSignal;
  onUpdate?: (partial: any) => void;
  context?: Partial<Record<string, unknown>>;
  toolCallId?: string;
}

export interface LoadOptions {
  /** Package directory containing `package.json` and `src/index.ts`. */
  packageDir: string;
  /** Entry point inside the package, relative to the package dir. Defaults to `src/index.ts`. */
  entry?: string;
  /** Extra environment for the extension factory and later calls. Set before import. */
  env?: Record<string, string | undefined>;
  /** Effective Pi settings returned by `pi.getSettings()`. */
  settings?: Record<string, unknown>;
  /** Working directory the extension runs in. Defaults to a temp dir. */
  cwd?: string;
  /** Reuse an existing agent dir, which models a reload: same on-disk configuration, new runtime. */
  agentDir?: string;
  /** Expose the Pi 1.12+ `pi.appendUsage` API; defaults to the older-host fallback. */
  appendUsage?: boolean;
}

/**
 * The scrub list lives in `config-env.mjs`, shared with the dev scripts that spawn a real `pi`; see
 * `test/repo.test.ts`, which keeps it in step with what the packages read.
 *
 * `EXTENSION_CONFIG_ENV_KEYS` are every variable an extension in this repository reads as configuration.
 * A load is a fresh runtime, so the harness owns its environment: what the shell the tests run in exports
 * must not reach an extension unless the test asks for it by name in `env:`. It did before, and the suite
 * then meant different things in different shells — `PI_TAKEOVER_MAX_CHAIN=100` in a `.bashrc`, or
 * `PI_MEMORY_FILENAME` set for one project, fails tests in packages no change touched. This is the guard
 * `pi-bg-tasks` already applies to the commands it spawns ("no `PI_*` leftovers from a parent pi process"),
 * pointed at the test process.
 *
 * `HOST_ENV_KEYS` are not an extension's configuration: `PI_CODING_AGENT_DIR` is set by `loadExtension`
 * itself, and the session variables are Pi's, which a `pi` running this suite has set for its extensions.
 */
export { EXTENSION_CONFIG_ENV_KEYS, HOST_ENV_KEYS } from "./config-env.mjs";

/**
 * Scrubbed for as long as any load is alive.
 *
 * Counted rather than per-load because the variables are read at different times — `PI_BG_TASKS_KEEP_RUNNING`
 * at call time, pi-takeover's at module load — and because two loads can be alive at once and disposed in any
 * order: a per-load snapshot restored by the first dispose would put the shell's value back under a load that
 * is still running.
 */
let activeLoads = 0;
let ambientConfigEnv: Record<string, string | undefined> | undefined;

function beginLoadEnvironment(): void {
  ambientConfigEnv ??= {};
  for (const key of EXTENSION_CONFIG_ENV_KEYS) {
    if (!(key in ambientConfigEnv)) ambientConfigEnv[key] = process.env[key];
    delete process.env[key];
  }
  activeLoads++;
}

function endLoadEnvironment(): void {
  activeLoads = Math.max(0, activeLoads - 1);
  if (activeLoads > 0 || !ambientConfigEnv) return;
  for (const [key, value] of Object.entries(ambientConfigEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  ambientConfigEnv = undefined;
}

/**
 * Load one extension in isolation.
 *
 * The agent dir is a temp directory, so anything the extension derives from `getAgentDir()`
 * (log directories, settings lookups) stays inside the test. Environment is restored on dispose.
 *
 * Vitest caches imported modules per test file. An extension that reads configuration at module
 * load (job registries, log directories, depth guards) needs `vi.resetModules()` before a second
 * load in the same file, otherwise the first load's environment is reused.
 */
export async function loadExtension(options: LoadOptions): Promise<LoadedExtension> {
  const packageDir = resolve(options.packageDir);
  const entry = options.entry ?? "src/index.ts";
  const agentDir = options.agentDir ? resolve(options.agentDir) : mkdtempSync(join(tmpdir(), "pi-ext-agent-"));
  // A caller-supplied agent dir outlives the load: it belongs to the test, not to this helper.
  const ownsAgentDir = options.agentDir === undefined;
  const cwd = options.cwd ? resolve(options.cwd) : mkdtempSync(join(tmpdir(), "pi-ext-cwd-"));
  // Same for a working directory this helper made. It used to be left behind: every load created one
  // and nothing removed it, so a test run ended with hundreds of directories in the temp dir.
  const ownsCwd = options.cwd === undefined;

  const savedEnv: Record<string, string | undefined> = {};
  // Scrubbed before anything is read, and before the test's own `env:` is applied, so a named value wins and
  // the shell's value is what goes back when the last load in the file is disposed.
  beginLoadEnvironment();
  const envKeys = ["PI_CODING_AGENT_DIR", ...Object.keys(options.env ?? {})];
  for (const key of envKeys) {
    savedEnv[key] = process.env[key];
  }
  process.env.PI_CODING_AGENT_DIR = agentDir;
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<string, RegisteredCommand>();
  const sent: SentMessage[] = [];
  const appendedEntries: AppendedEntry[] = [];
  const entryRenderers = new Map<string, (entry: any, options: any, theme: any) => any>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const calls: RecordedCall[] = [];
  const modelsSet: any[] = [];
  const thinkingLevelsSet: unknown[] = [];
  const usageRecords: UsageRecord[] = [];
  const modelSet = { ok: true };

  const api = new Proxy({} as ExtensionAPI, {
    get(_target, member: string) {
      calls.push({ prop: member, args: [] });

      switch (member) {
        case "registerTool":
          return (tool: ToolDefinition) => {
            if (tools.has(tool.name)) {
              throw new Error(`Extension registered tool "${tool.name}" twice`);
            }
            tools.set(tool.name, tool);
          };
        case "on":
          return (event: string, handler: (event: any, ctx: any) => unknown) => {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
            return () => {
              handlers.set(
                event,
                list.filter((entry) => entry !== handler),
              );
            };
          };
        case "registerCommand":
          return (name: string, options: { description?: string; handler: (args: string, ctx: any) => Promise<void> | void }) => {
            commands.set(name, { name, ...options });
          };
        case "sendUserMessage":
          return (content: unknown, options?: unknown) => {
            sent.push({ content, options });
          };
        case "appendUsage":
          if (!options.appendUsage) return undefined;
          return (record: UsageRecord) => {
            usageRecords.push(record);
          };
        case "appendEntry":
          return (customType: string, data?: unknown) => {
            appendedEntries.push({ customType, data });
          };
        case "registerEntryRenderer":
          return (customType: string, renderer: (entry: any, options: any, theme: any) => any) => {
            entryRenderers.set(customType, renderer);
            return () => {
              if (entryRenderers.get(customType) === renderer) entryRenderers.delete(customType);
            };
          };
        case "registerShortcut":
        case "registerFlag":
        case "registerMessageRenderer":
        case "registerToolRenderer":
          return () => () => {};
        case "getFlagValue":
          return () => undefined;
        case "setModel":
          // The host refuses when the provider has no credentials; a test decides what this returns.
          return (model: unknown) => {
            modelsSet.push(model);
            return Promise.resolve(modelSet.ok);
          };
        case "setThinkingLevel":
          return (level: unknown) => {
            thinkingLevelsSet.push(level);
          };
        case "getThinkingLevel":
          return () => undefined;
        case "getSettings":
          return () => options.settings ?? {};
        default:
          throw new Error(
            `The extension used pi.${member}, which the test harness does not implement. ` +
              `Add it to test/helpers/extension.ts so tests keep exercising the real code path.`,
          );
      }
    },
    has() {
      return true;
    },
  });

  let disposeState = true;
  try {
    const module = await importModule(join(packageDir, entry));
    const factory = module.default ?? module;
    await factory(api);
  } catch (error) {
    disposeState = false;
    endLoadEnvironment();
    if (ownsAgentDir) rmSync(agentDir, { recursive: true, force: true });
    if (ownsCwd) rmSync(cwd, { recursive: true, force: true });
    throw error;
  }

  const loaded: LoadedExtension = {
    api,
    tools,
    commands,
    sent,
    appendedEntries,
    entryRenderers,
    handlers,
    calls,
    modelsSet,
    modelSet,
    thinkingLevelsSet,
    usageRecords,
    agentDir,
    cwd,
    makeContext(overrides) {
      return makeToolContext({ cwd, agentDir, ...overrides });
    },
    async runCommand(name, args = "", context) {
      const command = commands.get(name);
      if (!command) {
        throw new Error(`Command "${name}" is not registered. Registered: ${[...commands.keys()].join(", ") || "none"}.`);
      }
      await command.handler(args, loaded.makeContext(context));
    },
    async callTool(name, params, callOptions = {}) {
      const tool = tools.get(name);
      if (!tool) {
        throw new Error(`Tool "${name}" is not registered. Registered: ${[...tools.keys()].join(", ") || "none"}.`);
      }
      const execute = tool.execute as unknown as ToolExecute;
      const ctx = loaded.makeContext(callOptions.context);
      return execute(callOptions.toolCallId ?? `call-${name}`, params, callOptions.signal, callOptions.onUpdate, ctx);
    },
    async emit(event, ctx) {
      const list = handlers.get(event.type) ?? [];
      const context = ctx ?? loaded.makeContext();
      const results: unknown[] = [];
      for (const handler of list) {
        results.push(await handler(event, context));
      }
      return results;
    },
    dispose() {
      if (!disposeState) return;
      disposeState = false;
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      endLoadEnvironment();
      if (ownsAgentDir) rmSync(agentDir, { recursive: true, force: true });
      if (ownsCwd) rmSync(cwd, { recursive: true, force: true });
    },
  };

  return loaded;
}

/** A tool context with just enough behaviour for the extensions under test. */
export function makeToolContext(options: { cwd: string; agentDir: string; [key: string]: unknown }): ExtensionToolContext {
  const sessionId = (options.sessionId as string) ?? "test-session";
  const sessionFile = (options.sessionFile as string) ?? join(options.agentDir, "sessions", `${sessionId}.jsonl`);

  const sessionManager = {
    getSessionId: () => sessionId,
    getSessionFile: () => sessionFile,
    getSessionDir: () => join(options.agentDir, "sessions"),
    getEntries: () => [],
    // An empty branch is what a session with no history has, so a test that cares about what is on the
    // branch passes its own `getBranch` — and one that does not is not accidentally told a history exists.
    getBranch: () => [],
    getLeafId: () => null,
  };

  const context = {
    mode: "print",
    hasUI: false,
    ui: undefined,
    sessionManager,
    modelRegistry: {
      // A catalogue that answers for anything: enough for an extension to look a recorded model up.
      find: (provider: string, modelId: string) => ({ provider, id: modelId, api: "test" }),
      getAll: () => [],
      getAvailable: () => [],
    },
    model: undefined,
    scopedModels: [],
    thinkingLevel: undefined,
    isIdle: () => false,
    isProjectTrusted: () => false,
    signal: AbortSignal.abort(),
    abort: () => {},
    hasPendingMessages: () => false,
    // "Pi cannot tell yet", which is what it answers for a session with nothing measured. A test that
    // wants a number passes `getContextUsage: () => ({ tokens, contextWindow, percent })`.
    getContextUsage: () => undefined,
    waitForIdle: async () => {},
    getSystemPrompt: () => "",
    getSystemPromptOptions: () => ({}),
    tools: [],
    executeTool: async () => {
      throw new Error("executeTool is not available in tests");
    },
    ...options,
  };

  return context as unknown as ExtensionToolContext;
}

/**
 * Import a module fresh. Vitest gives every test file its own module registry, so module-level
 * extension state is per file. Use `vi.resetModules()` when one file needs a second instance.
 */
export async function importModule(path: string): Promise<any> {
  return import(pathToFileURL(path).href);
}

/** Repository root, resolved from this file so tests can run from any working directory. */
export const repoRoot = resolve(import.meta.dirname, "..", "..");

export function packageDir(name: string): string {
  return resolve(repoRoot, "packages", name);
}

export interface TempDir {
  path: string;
  dispose(): void;
}

export function makeTempDir(prefix = "pi-ext-"): TempDir {
  const path = mkdtempSync(join(tmpdir(), prefix));
  return {
    path,
    dispose() {
      rmSync(path, { recursive: true, force: true });
    },
  };
}

/** Run `fn` with `process.argv[1]` replaced, which is how extensions locate the `pi` entry point. */
export async function withPiArgv<T>(scriptPath: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.argv[1];
  process.argv[1] = scriptPath;
  try {
    return await fn();
  } finally {
    process.argv[1] = saved ?? "";
  }
}
