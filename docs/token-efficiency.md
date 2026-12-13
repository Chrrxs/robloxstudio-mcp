# Token-efficiency contract

Version 3.0 treats the MCP wire surface as a budgeted public API.

## Agent options

The two stdio flags work independently in both editions. They do not change
the shared HTTP broker, the Studio plugin, or other clients.

- `--compact` returns a single text block instead of a JSON object for common
  reads and simple Luau values. Trees use indentation and canonical path suffixes;
  `+N children` marks unexpanded children. Search hits use `line:column`, with
  `line-` for context. Source reads keep line numbers, indentation and revisions.
  These tools omit `outputSchema`. Errors, path warnings, media, pending jobs and
  unrecognized result shapes keep their normal envelopes. Omit the flag for
  clients that parse JSON. The development Codex launcher uses `--compact`.
- `--defer-tools` advertises the common editing and playtest tools plus
  `load_tool`. Its `name` enum lists the other tools available to this connection.
  For example, call `load_tool` with `{"name":"capture_micro_profiler"}` and
  then call `capture_micro_profiler` normally. Loading never runs the tool.
  It registers the original schema and permission hints until disconnect.
  Only use this option if the client handles `notifications/tools/list_changed`;
  clients with a static catalog should use `--compact` alone.

## Catalog budget

The regression test caps the serialized default catalog at 53,552 characters,
tool descriptions at 120 characters, and argument descriptions at 64 characters.
The default catalog requires structured output schemas for every tool except
the Markdown-returning `get_roblox_docs` tool. The compact, deferred catalog
has its own 26,000-character cap. Change budgets only as an explicit API decision.

## Advertisement contract

- A tool description is one sentence that explains when or why to call it.
- Every input property describes its meaning and any constraint not already
  encoded by `enum`, `required`, bounds, or another JSON Schema keyword.
- Tool annotations contain only `readOnlyHint`, `destructiveHint`,
  `idempotentHint`, and `openWorldHint` behavior metadata.
- Server instructions hold shared constraints and cross-tool sequences. They are
  generated from the tools exposed by each server edition, so they never name an
  unavailable tool.
- Detailed workflows and safety notes are available on demand at
  `robloxstudio://tool-guides`. Official engine references remain available through
  the `robloxdocs://` resource templates.

The server advertises shared instructions once. Clients read the detailed tool
guide only when needed, and the guide is not part of the tool catalog.

## Response contract

- Modern 2026-07-28 clients receive JSON once, in `structuredContent`.
- Legacy 2025 clients receive one JSON text projection for compatibility.
- Human-readable Markdown and image/audio content remain content blocks.
- Known bundle, plugin-session, debug, and diagnostic metadata fields are
  removed at the protocol boundary.
- `get_connected_instances` returns standalone and edit processes as compact
  role-to-Peer maps. Temporary multiplayer processes appear only in their
  group's `instances` map, keyed by role-suffixed compact Instance IDs.
- Tool errors expose a short stable code, an actionable message, and only the
  recovery data a caller needs. Full diagnostics go to stderr.

The shared boundary in `packages/core/src/mcp-runtime.ts` owns catalog projection,
annotations, input/output schemas, result normalization, and public error shaping
for both HTTP and stdio transports.
