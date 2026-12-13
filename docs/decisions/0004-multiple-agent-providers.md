# ADR 0004: Multiple local agent providers

## Status

Accepted

## Decision

Normalize Codex tasks, Claude Code sessions, Antigravity conversations, DeepSeek Harness sessions, and OpenCode sessions into the existing thread record and card model. Provider-specific readers remain separate and read only local state. Cards carry a typed target: Codex, Antigravity (`antigravity://`), DeepSeek Harness (`dsh://`), and OpenCode (`opencode://`) cards open desktop deep links, while Claude cards launch `claude --resume <session-id>` in a native terminal.

- **Antigravity**: Reads `~/.gemini/antigravity/conversation_summaries.db` (read-only SQLite), folding subagents (`parent_conversation_id` / `nesting_depth > 0`) into their root conversation.
- **DeepSeek Harness**: Reads `~/.dsh/storages/session_projcache/sessions/*.json` (excluding archived sessions from `workspace.json`), falling back to multi-frame zstd-compressed `~/.dsh/sessions/*/*/session.v4.jsonl.zstd` logs via Node's built-in `zlib.zstdDecompressSync`.
- **OpenCode**: Reads `~/.local/share/opencode/opencode.db` (`session_v2` and active `question` tool calls in `session_part`), folding child sessions (`parent_id`) into their root session.

Claude Code sessions are discovered from recent JSONL transcripts below `~/.claude/projects`. Completed responses, API errors, active tool work, and explicit `AskUserQuestion` or `ExitPlanMode` tool calls map to the shared card statuses. The reader caches unchanged transcripts and ignores files older than the configured stale interval.

Scheduled-task transcripts carry a routine name in their injected `<scheduled-task>` marker. Runs with the same routine name collapse into one stable card, with the newest transcript providing the displayed status and resumable session ID. This keeps frequent routines from consuming every Stream Deck button while preserving direct access to the latest run.

## Context

Codex exposes local SQLite state and desktop deep links. Claude Code officially supports resuming a session by ID, but does not expose ordinary interactive sessions through a documented local status API. Its documented hooks include session IDs and transcript paths, but installing global hooks would modify user configuration and require coordinated cleanup.

## Consequences

- No Claude Code configuration changes or hooks are required.
- Session reopening follows Claude Code's documented `--resume` interface.
- Transcript parsing is isolated because the JSONL storage schema is not a documented public API and may change.
- Permission prompts that are not represented as explicit question tools may appear as working rather than asking.
- Claude routine grouping depends on an internal scheduled-task transcript marker and may need adjustment if Claude Code changes that format.
