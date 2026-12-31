# t3code-mcp — MCP Server for T3 Code

## Purpose

A standalone [MCP](https://modelcontextprotocol.io) server that lets any MCP client — Claude Code, Claude Desktop, and in the future a voice-driven model such as Hermes — see and control the agent threads running in a local **T3 Code** instance:

- See which threads exist and what state they're in (running, waiting for approval, done, errored).
- Read thread history (messages, tool activity, pending questions).
- Send messages to threads (continue work, answer the agent, kick off new work).
- Handle the interactive parts of a thread hands-free: approve/deny permission requests, answer agent questions, interrupt runs.

The driving use case is **eyes-free / voice control**: "what are my agents doing?", "read me the last reply on the auth thread", "tell it to also add tests", "approve that command" — from a phone or voice assistant while away from a screen.

## Architecture

```
┌─────────────┐  MCP (stdio, or           ┌──────────────┐  HTTP JSON API   ┌─────────────────┐
│ MCP client   │  streamable HTTP in P3)  │  t3code-mcp  │  Bearer token    │ T3 Code server  │
│ Claude Code /├─────────────────────────►│  (this repo) ├─────────────────►│ 127.0.0.1:3773  │
│ Hermes/voice │                          │  Node + TS   │                  │ (desktop app or │
└─────────────┘                          └──────────────┘                  │  npx t3)        │
                                                                            └─────────────────┘
```

**Standalone by design.** No dependency on the t3code monorepo. T3 Code's sanctioned external-automation surface is its plain HTTP JSON API (the same one the `t3 project` CLI uses), so we call it with `fetch` and mirror only the handful of wire shapes we need. This keeps the MCP server working across T3 Code updates without tracking its Effect-based internals.

### T3 Code integration points (verified against v0.0.34-nightly)

| Concern | Mechanism |
|---|---|
| Server discovery | `~/.t3/userdata/server-runtime.json` → `{origin, pid, port}`; overridable via `T3_ORIGIN` |
| Liveness probe | `GET /.well-known/t3/environment` (unauthenticated) |
| Protocol | Orchestration protocol 2 (T3 auto-update 2026-10-16): every orchestration HTTP call sends `x-t3-orchestration-protocol: 2` (without it: HTTP 400, empty body). V2 snapshots are mapped to the shapes below in `src/v2.ts`. Plan: `docs/plans/2026-10-16-t3-protocol-v2.md`. |
| List projects + threads | `GET /api/orchestration/shell` → V2 `{schemaVersion, snapshotSequence, projects[], threads[], archivedThreads[]}`; archived threads come from the RPC `orchestration.getArchivedShellSnapshot` |
| Thread detail (messages, activities, session) | `GET /api/orchestration/threads/:threadId` → V2 `{snapshotSequence, projection}` (full projection; `turnLimit`/`beforeCursor` applied client-side) |
| All mutations | WebSocket RPC `orchestration.dispatchCommand` at `/ws?orchestrationProtocol=2` (bearer header, Effect RPC JSON frames) with an `OrchestrationV2Command` (`message.dispatch`, `run.interrupt`, `runtime-request.respond`, `provider-session.detach`, `thread.metadata.update`, `thread.archive`, …). `POST /api/orchestration/dispatch` no longer exists (HTTP 404). |
| Auth | `Authorization: Bearer <token>`; token minted once via `npx t3 auth session issue --token-only --label t3code-mcp` (localhost is **not** unauthenticated). Reads need `orchestration:read`, dispatch needs `orchestration:operate`. |

Live updates over T3's WebSocket (Effect RPC subscriptions) are intentionally **out of scope**; Phase 3 uses polling (`wait_for_turn`, `wait_for_change`). Since protocol 2 the RPC socket is used for single request/response calls only (dispatch, archived snapshot).

### Key data-model facts

- A **thread** is a chat with one agent; the **session** is the provider process attached to it. `session.status ∈ idle|starting|running|ready|interrupted|stopped|error`; `latestTurn.state ∈ running|interrupted|completed|error`.
- Pending interactivity is surfaced on the thread shell as `hasPendingApprovals` / `hasPendingUserInput` / `hasActionableProposedPlan`; the request details (requestId, kind, detail) live in `activities` with kind `approval.requested` / `user-input.requested`, matched against `*.resolved`.
- `thread.turn.start` both sends a message and starts the agent turn; with a `bootstrap.createThread` block it creates thread (+ optional worktree) and sends the first message in one dispatch.
- Approval decisions: `accept | acceptForSession | decline | cancel`. Runtime modes: `approval-required | auto-accept-edits | auto | full-access`. Interaction modes: `default | plan`.
- All ids are client-generated UUIDv4 strings; `commandId` makes dispatches idempotent-ish; `createdAt` is overwritten server-side.

## Design principles for the tool surface

1. **Voice-first outputs.** Every tool returns compact JSON with human-meaningful fields (titles, one-line status, relative freshness) ahead of ids, so a voice model can speak results without post-processing. Long text is truncated with explicit `truncated: true` markers and a way to page for more.
2. **Attention-oriented.** The core question on the move is "what needs me?" — statuses are collapsed to a single `attention` field per thread: `needs-approval | needs-input | plan-ready | working | done | error | idle`.
3. **Safe defaults.** Sending to an existing thread reuses the thread's current model/runtime/interaction modes. Destructive or quota-burning actions (create thread, checkpoint revert) are explicit tools with required parameters, never side effects.
4. **Fail with instructions.** If the T3 server is down → say how to start it; 401 → say how to mint a token. Errors name the fix, since the person may be operating by voice with no way to debug.

## Tool surface by phase

### Phase 1 — Core visibility & messaging (the basics)

| Tool | Params | Behavior |
|---|---|---|
| `t3_status` | — | Server reachable? version, environment label, auth OK, counts: projects, active threads, threads needing attention. |
| `list_projects` | `activeOnly?` | Projects with id, title, workspaceRoot; thread counts per project. |
| `list_threads` | `projectId?`, `attention?`, `includeArchived?`, `limit?` (default 25) | Compact rows sorted by recency: id, title, project title, provider+model, `attention`, latest-turn state, branch, updatedAt. Filter by project or attention state. |
| `get_thread` | `threadId`, `turnLimit?` (default 5), `beforeCursor?`, `includeActivities?` | Messages of the last N turns (role, text, timestamps), session status, latest turn, pending approvals/questions **with requestIds and detail**, proposed plans, pagination cursor. |
| `send_message` | `threadId`, `message`, `runtimeMode?`, `interactionMode?` | `message.dispatch` (`start_immediately`; T3 queues it behind an active run) on an existing thread; a changed mode is set first with `thread.runtime-mode.set` / `thread.interaction-mode.set`. Returns dispatch sequence + turn confirmation. |

Infrastructure in this phase: origin discovery, token loading (`T3_TOKEN` env or `.env`), HTTP client with typed wire shapes, error mapping, stdio transport, registration docs for `claude mcp add`.

### Phase 2 — Control & interaction

| Tool | Params | Behavior |
|---|---|---|
| `pending_actions` | — | Cross-thread digest of everything blocked on the human: approvals (with command/file detail), questions (with options), actionable plans, errored sessions. The voice "inbox". |
| `respond_to_approval` | `threadId`, `requestId`, `decision` | `runtime-request.respond` with `decision` `accept/acceptForSession/decline/cancel`. |
| `respond_to_user_input` | `threadId`, `requestId`, `answers` | `runtime-request.respond` with `answers` keyed by question id. |
| `send_message` (gate) | `lane?`, `queue_entry?`, `ned_requested?` | See Launch desk: required only when the thread has no live session. |
| `create_thread` | `projectId`, `message`, `lane`, `queue_entry?`, `ned_requested?`, `title?`, `provider?`, `model?`, `effort?`, `runtimeMode?`, `interactionMode?` | Gated by the launch desk (see Launch desk below): launches only when a slot is free and nobody waits ahead, else answers `queued`. Effort defaults to `high`; `max` needs `ned_requested`. Two dispatches: `thread.create` then `message.dispatch` (`createdBy: user`, `creationSource: mcp`), the same flow as T3's own MCP. Model defaults to the project's `defaultModelSelection`, then the project's most recent thread's model. Threads run in the project workspace — worktree preparation is a WS-only service, so worktree threads must be started from the T3 UI. |
| `interrupt_thread` | `threadId` | `run.interrupt` on the active run; an error when nothing runs. |
| `stop_thread` | `threadId` | `provider-session.detach` for each provider session, as the T3 UI does (shuts down the provider process; thread stays). |
| `wait_for_turn` | `threadId`, `timeoutSeconds?` (default 120, max 300) | Poll until the latest turn leaves `running` **or** the thread starts waiting on approval/input; return final assistant text or what's being asked. Turns "send and check back" into one voice round-trip. |
| `archive_thread` / `unarchive_thread` | `threadId` | `thread.archive` / `thread.unarchive`. |
| `set_thread_title` | `threadId`, `title` | `thread.metadata.update` (nice for voice: "call this one 'auth bug'"). |
| `list_queued_messages` | `threadId?`, `limit?` (default 20, max 100) | Messages T3 holds behind a busy thread's running turn, read from the thread detail (`runs[]` with `status: "queued"`, text from the user message at `run.userMessageId`). Send order as the server delivers it: automatic completion deliveries first, then `queuePosition`, else `ordinal`; `position` 1 = next. Without `threadId`: every non-archived thread whose session is `running` or `starting` (an active run, a queued one included), most recently updated first, read one by one, at most 25 (`capped: true` and a note when more). Rows: thread, project, position, age, queuedAt, sender (`createdBy via creationSource`), text (300 chars, `truncated: true`, wrapped in `<untrusted-data>`), `automatic` when set, then threadId and runId. Plus `count`, `spoken`, `threadsChecked`, `unreadable[]` (threads that could not be read). Read-only. A paused queue on a thread without an active run is only seen with `threadId`. |
| `cancel_queued_message` | `threadId`, `runId`, `lane` | Re-reads the thread, checks the run exists and is `queued` (else an error naming the state: started -> `interrupt_thread`; cancelled/completed -> nothing to do), then `queued-run.cancel`. Re-reads after: `removed` text, `remaining` count, `runStatus`; a warning when T3 still shows it queued or the re-read fails. A dispatch that never reached T3 says "Not sent ... still queued". No retries. |
| `edit_queued_message` | `threadId`, `runId`, `message` (max 100,000 chars), `lane` | Same check, then `queued-run.edit` with `text` (attachments stay). Re-reads after: `old` and `new` text as T3 holds it; a warning when the text differs or the run is no longer queued. Blank `message` refused (use `cancel_queued_message`). T3 refuses edits of automatic completion deliveries and guest messages; its reason is returned. |

Queue rules: `lane` is the caller's exact session title. Every cancel and edit, and every failed one, is written to the launch desk `events.jsonl` (`queue_cancel`, `queue_edit`, `queue_cancel_failed`, `queue_edit_failed` with `thread_id`, `run_id`, `lane`, `preview` (120 chars), `new_preview` for edits, `sent` for failures, `sequence`). The server has no ownership check: cancel or edit only messages you sent; for another sender's message, tell that lane's lead. Out of scope: send now, steer, reorder, attachments.

### Phase 3 — Voice & remote layer

| Tool | Params | Behavior |
|---|---|---|
| `thread_digest` | `threadId`, `sinceMinutes?` | Chronological, TTS-friendly digest of recent activity: what the agent did (tool activity summarized), what it said (last assistant message), what it needs. Plain sentences, no markdown/code dumps. |
| `workspace_digest` | `activeOnly?` | One line per in-flight thread across all projects — the "drive home briefing". |
| `search_threads` | `query`, `limit?` | Substring/fuzzy match over titles + project names + branch from the shell snapshot (server-side search is WS-only). |
| `wait_for_change` | `timeoutSeconds?` (default 60, max 300) | Long-poll the shell snapshot; return when any thread changes attention state (turn completes, approval appears…). Enables a voice loop that stays quiet until something happens. |

Plus **remote transport**: `--http --port <p>` runs the MCP server as streamable HTTP with its own bearer auth (`MCP_HTTP_TOKEN`), bound to 127.0.0.1 by default, so Hermes or any remote voice agent can connect via Tailscale/tunnel while T3 Code itself stays localhost-only.

### Launch desk (cap and queue)

Design: `Infra/docs/superpowers/specs/2026-10-12-t3-launch-queue-design.md`. At most `T3_LAUNCH_CAP` (default 10) live T3 threads (session `running`, `ready`, `starting` or `interrupted`, not archived) across all lanes; the count is read from `GET /api/orchestration/shell` at decision time. The protocol 2 shell has no session state, so the session is derived: an active run or pending request is `running`/`starting`, a run that ended less than 30 minutes ago is synthetic `ready` (T3 releases an idle provider session after 30 minutes), older is `stopped`, a failed run is `error`. For launch-cap decisions, ticks and `launch_queue`, synthetic `ready` threads are verified against `GET /api/orchestration/threads/:threadId` (`providerSessions`, bounded concurrency and cap, failing closed on transient errors) so stopped threads release slots immediately. `stop_thread` triggers a best-effort desk tick after detaching sessions. `get_thread` and `send_message` read the real provider session status from the thread projection.

| Tool | Params | Behavior |
|---|---|---|
| `launch_wait` | `queue_entry`, `timeout_seconds?` (default 120, max 300) | Poll (re-granting with a fresh running count) until the entry is granted, expires or is cancelled, or the timeout passes. Returns state and position. |
| `launch_queue` | — | Read-only: running, cap, free, host memory, live grants, waiting list (position, lane, project, task, priority, age). Agent text wrapped in `<untrusted-data>`. |
| `launch_cancel` | `queue_entry`, `lane` | Cancel your own waiting or granted entry. |
| `launch_queue_move` | `queue_entry`, `before`, `lane`, `lead_token?` | Move a waiting entry before another (takes its priority class; the waiting list is renumbered). Only the OttoContext lead: `** OttoContext` after one status tag, or exactly `T3_LAUNCH_LEAD_LANE`, plus constant-time `lead_token` check when `T3_LAUNCH_LEAD_TOKEN[_FILE]` is configured; logged (token never logged). |

`send_message` to a thread without a live session (`stopped`, `error`, none) restarts the agent and is gated the same way (`lane`, `queue_entry?`, `ned_requested?`; entry kind `resume`, tied to that thread). Messages to running, ready, starting or interrupted threads are not gated.

Rules: Ned entries first, then first come, first served by a counter in `desk.json`; positions dense. A grant needs (running + grants + launches in progress + launches or failed attempts from the last 2 minutes that T3 does not show yet) < cap and host-guard commit < `T3_LAUNCH_MEMORY_BLOCK_PERCENT` (integer 50 to 95, default 85; a bad value uses 85 with one log line) (from `heartbeat.json`; unreadable or older than 2 minutes does not block, logged). A grant is tied to its lane, project and (resume) thread, holds its slot 10 minutes (`T3_LAUNCH_GRANT_MINUTES`), then expires and the next entry is granted. A grant is claimed (`launching`, token) for one launch; a second claim answers in progress; a refused connection (nothing reached T3) returns the grant, any other failure marks the entry `failed`; a desk failure after a successful launch is a `warning` on a success answer; a claim older than 5 minutes fails. Waiting entries expire after 24 hours. The last 200 entries are kept. Each server process re-grants every 30 seconds; `launch_wait` reads the T3 shell at most once per 30 s. State: `%LOCALAPPDATA%\OttoSystems\launch-desk\desk.json` (owner-only folder, verified once per process, refused if it cannot be made owner-only; `T3_LAUNCH_DESK_DIR`), whole-file writes under a `pid:uuid` lock file broken only when the holder pid is dead or the lock is 60 s or older (one breaker at a time, rename-aside, no put-back), and a write that checks its token before the rename; audit log `events.jsonl`.

Phase 2 (design section 10): effective cap = max(`baseCap`, `t3.live`) + `allowedExtra` (Host Guard formula; `allowedExtra` 0 means no extra) from Host Guard's `headroom.json` (`HOST_GUARD_HOME` or `%USERPROFILE%.host-guard`), at most `hardCap`, within [10 (`T3_LAUNCH_CAP`), 20]. Stale (older than `staleAfterSeconds`, default 120), unreadable or unknown-schema records, and `measuring` set, give the base cap. One extra grant at a time; `desk.json` keeps `last_extra_at`, and no further extra is granted until a record with `at` later than it arrives with `measuring` null. `desk.json` also keeps the last logged effective cap; a `cap` event (`effective`, `base`, `extra`, `reason`) is logged only on a change.

Explicit non-goals for now: file/terminal/preview control (T3 exposes these over WS RPC only), turn diffs, checkpoint revert (destructive; revisit with confirmation semantics), multi-environment fan-out (one T3 server per MCP instance; run several instances if needed).

## Security

- The T3 bearer token grants operate scope on all local agents — it lives in env/`.env` (0600), never in tool output or logs.
- HTTP transport mode requires its own bearer token and binds loopback unless `--host` is given explicitly.
- No tool ever echoes the token; `t3_status` reports auth as a boolean only.

## Failure modes

| Condition | Behavior |
|---|---|
| `server-runtime.json` missing / probe fails | Error: "T3 Code isn't running. Start the desktop app or `npx t3@latest`." |
| 401 | Error: "Token missing/expired. Run `npx t3 auth session issue --token-only --label t3code-mcp` and set T3_TOKEN." |
| Stale `server-runtime.json` (pid dead, port reused) | Probe `/.well-known/t3/environment` before first use; mismatch → treated as not running. |
| Dispatch rejection (schema/decider) | Surface T3's error body verbatim plus the command type attempted. |
