/**
 * pi-todo — a small, session-scoped task list.
 *
 * The latest list is stored as a custom session entry. Custom entries stay out of the model prompt,
 * survive extension reloads and resumes, and follow tree navigation: each branch reads its own saved
 * list. Tool results carry the list back to the model.
 */

import type { ExtensionAPI, ExtensionToolContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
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

const STATUS_ICONS: Record<TodoStatus, string> = {
  pending: "○",
  in_progress: "◐",
  completed: "✓",
  cancelled: "✕",
};

const STATUS_COLORS: Record<TodoStatus, "toolOutput" | "warning" | "success" | "error"> = {
  pending: "toolOutput",
  in_progress: "warning",
  completed: "success",
  cancelled: "error",
};

/**
 * Renderers can see partially streamed arguments and old session data. Keep presentation
 * total: malformed items are omitted instead of making Pi fall back to its JSON renderer.
 */
function displayTodos(value: unknown): Todo[] {
  if (!Array.isArray(value)) return [];

  return value.flatMap((item, index) => {
    if (!item || typeof item !== "object") return [];
    const input = item as Record<string, unknown>;
    if (typeof input.content !== "string" || input.content.length === 0) return [];

    const status = typeof input.status === "string" && STATUSES.has(input.status as TodoStatus) ? (input.status as TodoStatus) : "pending";
    const priority =
      typeof input.priority === "string" && PRIORITIES.has(input.priority as TodoPriority) ? (input.priority as TodoPriority) : "medium";

    return [
      {
        id: typeof input.id === "string" && input.id.length > 0 ? input.id : String(index + 1),
        content: input.content,
        status,
        priority,
      },
    ];
  });
}

function formatTodoList(todos: Todo[], theme: Theme, expanded: boolean): string {
  if (todos.length === 0) return theme.fg("muted", "No todos");

  const completed = todos.filter((todo) => todo.status === "completed").length;
  const display = expanded ? todos : todos.slice(0, 5);
  let text = theme.fg("muted", `${completed}/${todos.length} completed`);

  for (const todo of display) {
    const marker = theme.fg(STATUS_COLORS[todo.status], STATUS_ICONS[todo.status]);
    const id = theme.fg("accent", `#${todo.id}`);
    const content = theme.fg(todo.status === "completed" || todo.status === "cancelled" ? "dim" : "toolOutput", todo.content);
    const metadata = theme.fg("dim", `[${todo.status}; ${todo.priority}]`);
    text += `\n${marker} ${id} ${content} ${metadata}`;
  }

  if (!expanded && display.length < todos.length) {
    text += `\n${theme.fg("dim", `... ${todos.length - display.length} more`)}`;
  }
  return text;
}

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

    // Keep the call row compact. The result renderer owns the list so a write does not
    // display the same tasks twice.
    renderCall(args, theme) {
      const action = args?.action;
      const rawTodos = (args as { todos?: unknown } | undefined)?.todos;
      const actionLabel = action === "read" || action === "write" ? ` ${action}` : "";
      const count = action === "write" && Array.isArray(rawTodos) ? ` (${rawTodos.length})` : "";
      const suffix = `${actionLabel}${count}`;
      const text = theme.fg("toolTitle", theme.bold("todo")) + (suffix ? theme.fg("dim", suffix) : "");
      return new Text(text, 0, 0);
    },

    renderResult(result, options, theme, context) {
      const expanded = options?.expanded ?? false;
      const content = Array.isArray(result.content) ? result.content : [];
      const output = content
        .filter((part) => part.type === "text")
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n")
        .trim();
      const details = result.details as (Partial<TodoDetails> & { error?: string }) | undefined;

      if (context?.isError || result.isError || details?.error) {
        return new Text(theme.fg("error", details?.error || output || "Todo operation failed"), 0, 0);
      }

      let todos = details && Array.isArray(details.todos) ? displayTodos(details.todos) : undefined;

      // Details are present on current results. Parsing the text fallback also keeps
      // results from older sessions useful without ever showing their JSON to the user.
      if (!todos) {
        for (const part of content) {
          if (part.type !== "text" || !part.text) continue;
          try {
            const parsed = JSON.parse(part.text) as { todos?: unknown } | null;
            if (Array.isArray(parsed?.todos)) {
              todos = displayTodos(parsed.todos);
              break;
            }
          } catch {
            // Plain text results are handled by the fallback below.
          }
        }
      }

      if (todos) return new Text(formatTodoList(todos, theme, expanded), 0, 0);
      return new Text(output ? theme.fg("toolOutput", output) : theme.fg("muted", "No todos"), 0, 0);
    },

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
