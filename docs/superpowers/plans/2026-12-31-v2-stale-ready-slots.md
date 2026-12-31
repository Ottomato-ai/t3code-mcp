# Fix V2 Launch Desk Stale Synthetic Ready Slots

## Problem

Under T3 orchestration protocol 2 (`x-t3-orchestration-protocol: 2`), `GET /api/orchestration/shell` omits `providerSessions`. `sessionFromShell()` in `src/v2.ts` therefore synthesizes `session.status = "ready"` for any unarchived thread whose latest run ended within `IDLE_RELEASE_MS` (30 minutes).

Because `runningThreadIds(shell)` counts every thread whose status is in `LIVE_SESSION_STATES` (`running`, `ready`, `starting`, `interrupted`), any thread explicitly stopped via `stop_thread`, detached in the T3 UI, or exited early continues holding a launch-cap slot for up to 30 minutes in `launch_queue`, `create_thread`, `send_message` (resume gate), `launch_wait`, and `LaunchDesk.tickOnce()`.

Meanwhile, `GET /api/orchestration/threads/:id` (`sessionFromDetail()` in `src/v2.ts`) already reads `projection.providerSessions` and maps detached sessions to `status: "stopped"`.

## Design

1. **Tag synthetic V2 shell `"ready"` sessions (`src/model.ts`, `src/v2.ts`)**:
   - Add optional `synthetic?: boolean` on `Session` (internal field; not emitted by `threadRow()` or `get_thread`).
   - Set `synthetic: true` in `sessionFromShell()` only when `held === true` (the `IDLE_RELEASE_MS` heuristic that produces `status: "ready"`). Active runs (`running`/`starting`), `stopped`, `error`, `sessionFromDetail()`, and V1 shells never set `synthetic: true`.
2. **Verify synthetic `"ready"` candidates via thread detail (`src/desk/running.ts`)**:
   - Keep `runningThreadIds(shell)` unchanged for synchronous callers and unit tests.
   - Add `resolveRunningThreadIds(client, shell, opts?)`:
     - Active/non-synthetic live threads (`!t.archivedAt && LIVE_SESSION_STATES.includes(status) && t.session?.synthetic !== true`) are kept directly with zero extra HTTP calls.
     - Non-archived synthetic `"ready"` candidates (`t.session?.synthetic === true && LIVE_SESSION_STATES.includes(status)`) are sorted most-recently-updated first and up to `MAX_DETAIL_VERIFY` (default 30) are verified via `client.thread(id, { turnLimit: 1 })` with bounded concurrency (`VERIFY_CONCURRENCY = 6`).
     - A verified candidate is kept only if `!detail.thread.archivedAt && LIVE_SESSION_STATES.includes(detail.thread.session?.status ?? "")`.
     - If `client.thread(id)` throws a `T3Error` with `status === 404` (deleted thread), the candidate is excluded.
     - Fail closed on any other error (timeout, HTTP 5xx, network error), missing `client.thread`, or candidates beyond `MAX_DETAIL_VERIFY`: keep the candidate counted as running so a transient error can never over-admit past the launch cap.
3. **Wire all launch-desk call sites (`src/desk/desk.ts`, `src/tools/desk.ts`, `src/tools/phase1.ts`, `src/tools/phase2.ts`)**:
   - Replace `runningThreadIds(shell)` with `await resolveRunningThreadIds(client, shell)` in `LaunchDesk.tickOnce()`, `launch_queue`, `send_message` (resume gate), and `create_thread`.
   - In `stop_thread`, after detaching provider sessions, run best-effort `await getDesk().tickOnce(client)` (wrapped in `try/catch` so a desk or refresh error never fails a completed stop) so waiting queue entries are granted immediately when a slot frees.
4. **Tests (strict TDD)**:
   - Write failing tests first across `test/v2-map.test.mjs`, `test/desk-tools.test.mjs`, `test/v2-tools.test.mjs`, and a dedicated `test/running.test.mjs` (added to `package.json` `test` script), observe RED, then implement minimal production code to reach GREEN.

## Completion contract

Source: Issue report on V2 `launch_queue` stale-slot retention (2026-12-31).
Baseline: taken 2026-12-31T16:20:46Z at f66b96e8722ca24e6619dd2d74ab537b8af0156a: `npm.cmd test` -> exit 0 (all 15 test suites pass); live V2 shell vs detail probe -> 3 detached threads within 30 min reported as synthetic `ready` in shell and counted as running by `launch_queue` despite `providerSessions: []` in detail.

| Mark | Pass mark | Evidence |
|---|---|---|
| M1 | V2 shell sessions synthesized as `"ready"` from `IDLE_RELEASE_MS` are marked `synthetic: true` (`src/v2.ts`, `src/model.ts`), while active runs, `sessionFromDetail`, and V1 shells are not marked synthetic and public tool outputs stay unchanged. | `src/model.ts:49`, `src/v2.ts:175-183`, `src/format.ts:31`; `node --test test/v2-map.test.mjs` PASS (24/24, verifying `synthetic === true` only on idle-window shell `ready`, `undefined` on active runs/stopped/`detailFromV2`) at `d2f4951`. |
| M2 | `resolveRunningThreadIds` (`src/desk/running.ts`) verifies non-archived synthetic `"ready"` threads via `client.thread(id, { turnLimit: 1 })` with bounded concurrency and cap, excluding detached/stopped/archived/404 threads while failing closed on transient errors, missing `thread()`, or excess candidates. | `src/desk/running.ts:16-111`; `node --test test/running.test.mjs` PASS (8/8, verifying 0 detail calls for non-synthetic threads, `{ turnLimit: 1 }` detail verification, 404/archived/stopped exclusion, `NaN`/`Infinity`/negative clamping, malformed detail fail-closed, and pre-`providerSessions` active-run TOCTOU liveness) at `d2f4951`. |
| M3 | All launch-desk call sites (`LaunchDesk.tickOnce`, `launch_queue`, `create_thread`, `send_message` resume gate) use `resolveRunningThreadIds` and `stop_thread` triggers best-effort `desk.tickOnce(client)` after detaching sessions. | `src/desk/desk.ts:414-426`, `src/tools/desk.ts:157-159`, `src/tools/phase1.ts:272-288`, `src/tools/phase2.ts:256-268,384-388`; `node --test --test-name-pattern="synthetic\|stop_thread triggers\|maybeTick cooldown" test/desk-tools.test.mjs` PASS (6/6) at `d2f4951`. |
| M4 | Strict TDD regression tests cover synthetic tagging, `resolveRunningThreadIds` edge cases, and MCP launch-desk/stop flows, with full `npm test` (including `tsc` and all test suites) exiting 0 with 0 failures and 0 skips. | `npm.cmd test` PASS (exit 0, `tsc` + all 16 suites including `test/running.test.mjs` 8/8, `test/v2-map.test.mjs` 24/24, `test/desk-tools.test.mjs`, `test/v2-tools.test.mjs` 10/10, `test/queue-tools.test.mjs` 33/33, `test/deps-audit.test.mjs` 7/7; 0 failed, 0 skipped) at `d2f4951`. |
| M5 | Live read-only check against the local V2 T3 server proves `resolveRunningThreadIds` excludes detached synthetic `"ready"` threads and matches real `providerSessions`, and pre-push gates (`review-checks.mjs`, `check-contract.sh`, `gitleaks`, Cold Adversarial Review `VERDICT: PASS`) pass. | Live read-only probe against local V2 server (`dist/client.js` + `dist/desk/running.js` at `d2f4951`): `rawRunningCount=7 -> resolvedRunningCount=5` (`excludedCount=2` detached synthetic ready in 272 ms); `gitleaks git` 3 commits 0 leaks exit 0; `review-checks.mjs` 0 block 0 look; Cold Adversarial Review (`ae896cc1`) `VERDICT: PASS` across axes 1-6. |
