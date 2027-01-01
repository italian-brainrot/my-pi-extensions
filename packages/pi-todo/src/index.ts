/**
 * pi-todo — a small, session-scoped task list.
 *
 * The latest list is stored as a custom session entry. Custom entries stay out of the model prompt,
 * survive extension reloads and resumes, and follow tree navigation: each branch reads its own saved
 * list. Tool results carry the list back to the model.
 */

import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const TODO_ENTRY_TYPE = "pi-todo";
export const MAX_TODOS = 100;

/** Deliberately short: this becomes a rule in Pi's system prompt whenever the tool is active. */
export const TODO_GUIDELINE =
  "For multi-step work, write todos when steps are known and update them after each step. Keep exactly one item in_progress; write replaces the full list.";

const TodoStatus = Type.Union(
  [Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed"), Type.Literal("cancelled")],
  { description: "Current status (default: pending)", default: "pending" },
);

const TodoPriority = Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")], {
  description: "Priority (default: medium)",
  default: "medium",
});

const TodoItem = Type.Object({
  id: Type.String({ description: "Stable unique ID", minLength: 1 }),
  content: Type.String({ description: "Short task description", minLength: 1 }),
  status: Type.Optional(TodoStatus),
  priority: Type.Optional(TodoPriority),
});

const TodoArgs = Type.Object({
  action: Type.Union([Type.Literal("read"), Type.Literal("write")], {
    description: "read returns the list; write replaces it",
  }),
  todos: Type.Optional(
    Type.Array(TodoItem, {
      description: "Full replacement list; required for write",
      maxItems: MAX_TODOS,
    }),
  ),
});

type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";
type TodoPriority = "low" | "medium" | "high";

export interface Todo {
  id: string;
  content: string;
  status: TodoStatus;
  priority: TodoPriority;
}

interface TodoDetails {
  verb: "Retrieved" | "Updated";
  todos: Todo[];
  total_count: number;
}

const STATUSES = new Set<TodoStatus>(["pending", "in_progress", "completed", "cancelled"]);
const PRIORITIES = new Set<TodoPriority>(["low", "medium", "high"]);

/** Validate and apply defaults. Pi validates normal calls against the schema; this also protects direct calls. */
function normalizeTodos(value: unknown): Todo[] {
  if (!Array.isArray(value)) throw new Error('todo write requires a "todos" array');
  if (value.length > MAX_TODOS) throw new Error(`Cannot store more than ${MAX_TODOS} todos`);

  const ids = new Set<string>();
  return value.map((item, index) => {
    if (!item || typeof item !== "object") throw new Error(`Todo item ${index} must be an object`);
    const input = item as Record<string, unknown>;
    if (typeof input.id !== "string" || input.id.length === 0) throw new Error(`Todo item ${index} needs a non-empty id`);
    if (typeof input.content !== "string" || input.content.length === 0) {
      throw new Error(`Todo item ${index} needs non-empty content`);
    }
    if (ids.has(input.id)) throw new Error("Todo IDs must be unique");
    ids.add(input.id);

    const status = input.status ?? "pending";
    const priority = input.priority ?? "medium";
    if (typeof status !== "string" || !STATUSES.has(status as TodoStatus)) {
      throw new Error(`Todo item ${index} has an invalid status`);
    }
    if (typeof priority !== "string" || !PRIORITIES.has(priority as TodoPriority)) {
      throw new Error(`Todo item ${index} has an invalid priority`);
    }

    return { id: input.id, content: input.content, status: status as TodoStatus, priority: priority as TodoPriority };
  });
}

/** The latest list on this exact branch; a damaged newest entry reads empty instead of reviving an older one. */
function savedTodos(ctx: ExtensionToolContext): Todo[] {
  const entries = ctx.sessionManager.getBranch();
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index] as { type?: string; customType?: string; data?: unknown } | undefined;
    if (entry?.type !== "custom" || entry.customType !== TODO_ENTRY_TYPE) continue;
    if (!entry.data || typeof entry.data !== "object") return [];

    try {
      return normalizeTodos((entry.data as { todos?: unknown }).todos);
    } catch {
      // A damaged newer entry must not make an older list look current.
      return [];
    }
  }
  return [];
}

function result(verb: TodoDetails["verb"], todos: Todo[]) {
  const details: TodoDetails = { verb, todos, total_count: todos.length };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(details) }],
    details,
  };
}

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: "todo",
    label: "Todo",
    description: "Read the current todo list or replace it with a full list.",
    promptSnippet: "Track tasks for multi-step work",
    promptGuidelines: [TODO_GUIDELINE],
    parameters: TodoArgs,
    executionMode: "sequential",

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { action, todos } = params as { action: "read" | "write"; todos?: unknown };
      if (action === "read") return result("Retrieved", savedTodos(ctx));
      if (action !== "write") throw new Error("todo action must be read or write");

      const next = normalizeTodos(todos);
      // No await occurs between validation and append; sequential execution keeps branch writes ordered.
      pi.appendEntry(TODO_ENTRY_TYPE, { todos: next });
      return result("Updated", next);
    },
  });
}
