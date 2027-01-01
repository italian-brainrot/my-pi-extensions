import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type LoadedExtension,
  type LoadOptions,
  loadExtension,
  makeTempDir,
  packageDir,
  type TempDir,
} from "../../../test/helpers/extension.ts";
import { MAX_TODOS, TODO_ENTRY_TYPE, TODO_GUIDELINE } from "../src/index.ts";

let ext: LoadedExtension | undefined;
const temporaryDirs: TempDir[] = [];

async function load(options: Partial<LoadOptions> = {}): Promise<LoadedExtension> {
  ext = await loadExtension({ packageDir: packageDir("pi-todo"), ...options });
  return ext;
}

afterEach(() => {
  ext?.dispose();
  ext = undefined;
  for (const dir of temporaryDirs.splice(0)) dir.dispose();
  vi.resetModules();
});

function modelResult(result: any) {
  return JSON.parse(result.content[0].text);
}

const uiTheme = {
  fg: (_token: string, text: string) => text,
  bold: (text: string) => text,
} as any;

function rendered(component: any): string {
  return component.render(1000).join("\n");
}

function savedEntry(todos: unknown, customType = TODO_ENTRY_TYPE) {
  return { type: "custom", customType, data: { todos } };
}

/** A session whose branch advances when the harness records pi.appendEntry(). */
function session(current: LoadedExtension, initialBranch: any[] = []) {
  const branch = [...initialBranch];
  const base = current.makeContext();
  let synced = 0;

  return {
    branch,
    context: {
      sessionManager: {
        ...base.sessionManager,
        getBranch: () => branch,
      },
    },
    sync() {
      while (synced < current.appendedEntries.length) {
        const entry = current.appendedEntries[synced++]!;
        branch.push({ type: "custom", ...entry, id: `entry-${synced}`, parentId: null, timestamp: "" });
      }
    },
  };
}

describe("registration", () => {
  it("adds only the todo tool and concise prompt guidance", async () => {
    const current = await load();
    const tool = current.tools.get("todo")!;

    expect([...current.tools.keys()]).toEqual(["todo"]);
    expect(current.commands.size).toBe(0);
    expect(current.handlers.size).toBe(0);
    expect(tool.description).toBe("Read the current todo list or replace it with a full list.");
    expect(tool.promptSnippet).toBe("Track tasks for multi-step work");
    expect(tool.promptGuidelines).toEqual([
      "For multi-step work, write todos when steps are known and update them after each step. Keep exactly one item in_progress; write replaces the full list.",
    ]);
    expect(TODO_GUIDELINE.length).toBeLessThan(200);
    expect((tool.parameters as any).properties.todos.maxItems).toBe(MAX_TODOS);
    expect(typeof tool.renderCall).toBe("function");
    expect(typeof tool.renderResult).toBe("function");
  });
});

describe("Pi UI rendering", () => {
  it("renders a concise call instead of the JSON arguments", async () => {
    const current = await load();
    const tool = current.tools.get("todo")!;
    const component = tool.renderCall!(
      {
        action: "write",
        todos: [
          { id: "1", content: "Inspect the code" },
          { id: "2", content: "Run the tests" },
        ],
      },
      uiTheme,
      {} as any,
    );

    const text = rendered(component);
    expect(text).toContain("todo write (2)");
    expect(text).not.toContain('"action"');
    expect(text).not.toContain('"todos"');
  });

  it("renders the result as tasks with their status and priority", async () => {
    const current = await load();
    const tool = current.tools.get("todo")!;
    const result = await current.callTool("todo", {
      action: "write",
      todos: [
        { id: "1", content: "Inspect the code", status: "in_progress", priority: "high" },
        { id: "2", content: "Run the tests", status: "completed" },
      ],
    });
    const component = tool.renderResult!(result, { expanded: false, isPartial: false }, uiTheme, { isError: false } as any);

    const text = rendered(component);
    expect(text).toContain("Inspect the code");
    expect(text).toContain("in_progress");
    expect(text).toContain("high");
    expect(text).toContain("Run the tests");
    expect(text).toContain("completed");
    expect(text).toContain("medium");
    expect(text).toContain("✓");
    expect(text).not.toContain('"verb"');
    expect(text).not.toContain('"todos"');
  });

  it("collapses long lists and reveals every task when expanded", async () => {
    const current = await load();
    const tool = current.tools.get("todo")!;
    const result = await current.callTool("todo", {
      action: "write",
      todos: Array.from({ length: 6 }, (_, index) => ({ id: String(index + 1), content: `Task ${index + 1}` })),
    });

    const collapsed = rendered(tool.renderResult!(result, { expanded: false, isPartial: false }, uiTheme, { isError: false } as any));
    const expanded = rendered(tool.renderResult!(result, { expanded: true, isPartial: false }, uiTheme, { isError: false } as any));

    expect(collapsed).toContain("... 1 more");
    expect(collapsed).not.toContain("Task 6");
    expect(expanded).toContain("Task 6");
  });

  it("shows an empty state and can recover list data without details", async () => {
    const current = await load();
    const tool = current.tools.get("todo")!;
    const empty = await current.callTool("todo", { action: "read" });
    const emptyText = rendered(tool.renderResult!(empty, { expanded: false, isPartial: false }, uiTheme, { isError: false } as any));
    expect(emptyText).toContain("No todos");
    expect(emptyText).not.toContain('"verb"');

    const legacy = {
      content: [
        {
          type: "text",
          text: JSON.stringify({ verb: "Retrieved", todos: [{ id: "old", content: "Old session task" }], total_count: 1 }),
        },
      ],
    };
    const legacyText = rendered(
      tool.renderResult!(legacy as any, { expanded: false, isPartial: false }, uiTheme, { isError: false } as any),
    );
    expect(legacyText).toContain("Old session task");
    expect(legacyText).toContain("pending");
    expect(legacyText).not.toContain('"todos"');
  });
});

describe("read and write", () => {
  it("reads an empty list", async () => {
    const current = await load();
    const result = await current.callTool("todo", { action: "read" });
    const expected = { verb: "Retrieved", todos: [], total_count: 0 };

    expect(modelResult(result)).toEqual(expected);
    expect(result.details).toEqual(expected);
  });

  it("writes defaults, persists them, and reads them back", async () => {
    const current = await load();
    const state = session(current);
    const todos = [{ id: "1", content: "Inspect the code", status: "pending", priority: "medium" }];

    const written = await current.callTool(
      "todo",
      { action: "write", todos: [{ id: "1", content: "Inspect the code" }] },
      { context: state.context },
    );

    expect(modelResult(written)).toEqual({ verb: "Updated", todos, total_count: 1 });
    expect(current.appendedEntries).toEqual([{ customType: TODO_ENTRY_TYPE, data: { todos } }]);

    state.sync();
    const read = await current.callTool("todo", { action: "read" }, { context: state.context });
    expect(modelResult(read)).toEqual({ verb: "Retrieved", todos, total_count: 1 });
  });

  it("replaces the full list, preserves explicit fields, and can clear it", async () => {
    const current = await load();
    const state = session(current);

    await current.callTool(
      "todo",
      {
        action: "write",
        todos: [
          { id: "1", content: "Old task" },
          { id: "2", content: "Another old task" },
        ],
      },
      { context: state.context },
    );
    state.sync();

    const replacement = [{ id: "2", content: "Finished task", status: "completed", priority: "high" }];
    await current.callTool("todo", { action: "write", todos: replacement }, { context: state.context });
    state.sync();

    let read = await current.callTool("todo", { action: "read" }, { context: state.context });
    expect(modelResult(read).todos).toEqual(replacement);

    await current.callTool("todo", { action: "write", todos: [] }, { context: state.context });
    state.sync();
    read = await current.callTool("todo", { action: "read" }, { context: state.context });
    expect(modelResult(read)).toEqual({ verb: "Retrieved", todos: [], total_count: 0 });
  });
});

describe("validation", () => {
  it("rejects a write without a list", async () => {
    const current = await load();
    await expect(current.callTool("todo", { action: "write" })).rejects.toThrow('requires a "todos" array');
    expect(current.appendedEntries).toEqual([]);
  });

  it("rejects an unknown action", async () => {
    const current = await load();
    await expect(current.callTool("todo", { action: "delete" })).rejects.toThrow("action must be read or write");
    expect(current.appendedEntries).toEqual([]);
  });

  it("rejects duplicate ids", async () => {
    const current = await load();
    const todos = [
      { id: "same", content: "One" },
      { id: "same", content: "Two" },
    ];

    await expect(current.callTool("todo", { action: "write", todos })).rejects.toThrow("Todo IDs must be unique");
    expect(current.appendedEntries).toEqual([]);
  });

  it("enforces the item cap in the executor as well as the schema", async () => {
    const current = await load();
    const todos = Array.from({ length: MAX_TODOS + 1 }, (_, index) => ({ id: String(index), content: `Task ${index}` }));

    await expect(current.callTool("todo", { action: "write", todos })).rejects.toThrow(`Cannot store more than ${MAX_TODOS} todos`);
    expect(current.appendedEntries).toEqual([]);
  });

  it.each([
    [{ content: "Missing id" }, "non-empty id"],
    [{ id: "1" }, "non-empty content"],
    [{ id: "1", content: "Bad", status: "doing" }, "invalid status"],
    [{ id: "1", content: "Bad", priority: "urgent" }, "invalid priority"],
  ])("rejects malformed items without saving them", async (item, message) => {
    const current = await load();
    await expect(current.callTool("todo", { action: "write", todos: [item] })).rejects.toThrow(message as string);
    expect(current.appendedEntries).toEqual([]);
  });
});

describe("session state", () => {
  it("uses the latest entry on the current branch only", async () => {
    const current = await load();
    const oldTodos = [{ id: "old", content: "Old branch", status: "pending", priority: "medium" }];
    const newTodos = [{ id: "new", content: "Current branch", status: "in_progress", priority: "high" }];
    const state = session(current, [savedEntry(oldTodos), savedEntry([], "another-extension"), savedEntry(newTodos)]);

    const read = await current.callTool("todo", { action: "read" }, { context: state.context });
    expect(modelResult(read).todos).toEqual(newTodos);

    const otherBranch = session(current);
    const empty = await current.callTool("todo", { action: "read" }, { context: otherBranch.context });
    expect(modelResult(empty).todos).toEqual([]);

    const navigatedBack = session(current, [savedEntry(oldTodos)]);
    const old = await current.callTool("todo", { action: "read" }, { context: navigatedBack.context });
    expect(modelResult(old).todos).toEqual(oldTodos);
  });

  it("reads empty instead of reviving an older list after damaged state", async () => {
    const current = await load();
    const valid = [{ id: "1", content: "Valid", status: "pending", priority: "medium" }];
    const state = session(current, [savedEntry(valid), savedEntry([{ id: "broken" }])]);

    const read = await current.callTool("todo", { action: "read" }, { context: state.context });
    expect(modelResult(read).todos).toEqual([]);
  });

  it("recovers from session entries in a fresh extension runtime", async () => {
    const agentDir = makeTempDir("pi-todo-agent-");
    const cwd = makeTempDir("pi-todo-cwd-");
    temporaryDirs.push(agentDir, cwd);

    const first = await load({ agentDir: agentDir.path, cwd: cwd.path });
    const state = session(first);
    const todos = [{ id: "1", content: "Survives reload", status: "in_progress", priority: "low" }];
    await first.callTool("todo", { action: "write", todos }, { context: state.context });
    state.sync();
    const branch = state.branch;

    first.dispose();
    ext = undefined;
    vi.resetModules();

    const second = await load({ agentDir: agentDir.path, cwd: cwd.path });
    const resumed = session(second, branch);
    const read = await second.callTool("todo", { action: "read" }, { context: resumed.context });
    expect(modelResult(read).todos).toEqual(todos);
  });
});
