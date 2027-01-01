# pi-todo

Adds a `todo` tool for tracking multi-step work without keeping a separate state file. It follows
Mistral Vibe's basic todo model: read the current list, or write a full replacement with statuses and
priorities. Its system-prompt guidance is intentionally short.

## Install

Load every extension in this repository:

```bash
pi install .
```

Or only this package:

```bash
pi install ./packages/pi-todo
```

Try it for one run without changing your settings:

```bash
pi -e ./packages/pi-todo/src/index.ts
```

## Usage

The model can call the tool directly:

```json
{
  "action": "write",
  "todos": [
    { "id": "1", "content": "Inspect the code", "status": "in_progress", "priority": "high" },
    { "id": "2", "content": "Run the tests" }
  ]
}
```

- `action: "read"` returns the current list.
- `action: "write"` replaces the entire list. Pass `todos: []` to clear it; include every item you
  want to keep.
- `status` is `pending`, `in_progress`, `completed`, or `cancelled` and defaults to `pending`.
- `priority` is `low`, `medium`, or `high` and defaults to `medium`.
- IDs must be non-empty and unique within a list. A list can contain at most 100 items.

Results contain JSON with `verb`, `todos`, and `total_count`; the same data is available in the tool
result's `details` for programmatic callers. In Pi's TUI, the call is shown as a concise `todo` action
and the result is rendered as a checklist with IDs, statuses, and priorities. Long lists show the first
five tasks until the tool output is expanded. The model still receives the JSON result. The prompt
guideline says to create the list when the steps are known, update it after each step, and keep exactly
one item `in_progress`.

The list belongs to the current session branch. It is saved in a Pi custom session entry, not sent as
an extra prompt or user message, and is recovered from that entry after an extension reload or session
resume. Navigating to another branch reads that branch's list; a new session starts empty. A damaged
saved entry reads as empty rather than reviving an older list.

## Configuration

| Setting | Default | Effect |
| ------- | ------- | ------ |
| none    |         |        |

## Development

```bash
npx vitest --run packages/pi-todo
npm run check
npm run dev -- --only pi-todo
```

The tests drive the registered tool through the shared harness. They cover defaults, full replacement
and clearing, validation, branch isolation, damaged entries, and recovery by a fresh extension runtime.
The repository's `test/load.test.ts` also loads the package through Pi's own extension loader.
