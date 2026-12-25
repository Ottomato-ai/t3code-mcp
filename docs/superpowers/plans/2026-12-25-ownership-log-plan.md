# Durable Thread Ownership Log (`ownership.jsonl`) Implementation Plan

Date: 2026-12-25
Branch: `feat/ownership-log` (base `origin/main` at `ae82b4a`)

## Completion contract

Source: Local launch-desk durability requirement for thread lifecycle tracking (`ownership.jsonl`, schema `t3code-mcp.ownership/v1`)
Baseline: taken 2026-12-25T08:25:51Z at ae82b4a: `pnpm test` exits 0 across 14 existing test files (`desk.json` trims completed history at `HISTORY_LIMIT = 200`; no `ownership.jsonl` file or `DeskStore.logOwnership` method exists; `create_thread` accepts no optional `owner_session_id`, `owner_agent_id`, `handoff_id`, or `report_protected` fields)

| Mark | Pass mark (from the spec) | Evidence |
|---|---|---|
| M1 | `DeskStore.logOwnership` appends single-line NDJSON (`schema: "t3code-mcp.ownership/v1"`, UTC ISO `at`, thread/project/workspace/lane/model/owner metadata) to `<dir>/ownership.jsonl` under owner-only directory ACL (`ensureDir()`), never trimmed at `HISTORY_LIMIT = 200`. | `node --test test/ownership-log.test.mjs` test 1 passes: writes 210 records to `store.ownershipFile` (`<dir>/ownership.jsonl`) via `ensureDir()` + mode `0o600` append, asserts all 210 lines remain intact with `schema: "t3code-mcp.ownership/v1"` and valid ISO `at`; `src/desk/store.ts:572-599`. |
| M2 | `create_thread` accepts optional `owner_session_id`, `owner_agent_id`, `handoff_id`, and `report_protected` inputs (without violating `deps-audit.test.mjs` zod/v3 array/set/map guard) and writes an ownership record on every successful launch, and NEVER writes one when queued or failed. | `node --test test/ownership-log.test.mjs` test 3 (passes: launch writes 1 record with `workspace_root`, `owner_session_id`, `owner_agent_id`, `handoff_id`, `report_protected`; queued launch and failed `thread.create` write 0 records) and `node --test test/deps-audit.test.mjs` (7/7 pass); `src/tools/phase2.ts:197-216,302-317`. |
| M3 | Hostile control/BiDi characters and oversized strings in ownership fields are stripped and clamped to bounded lengths so single-line JSONL integrity is preserved. | `node --test test/ownership-log.test.mjs` test 2 passes: injects `\n`, `\r`, `\x00`, `\x07`, `\x1B`, `\u200F`, `\u202E`, `\u2028`, `\u2029` and oversized strings; verifies raw `ownership.jsonl` has 1 line with zero `\u2028`/`\u2029`/control/BiDi chars and exact clamped lengths (`1024/512/256/64`); `src/desk/store.ts:462-472`. |
| M4 | Ownership log write failures never throw out of `create_thread` or trigger duplicate thread retries; they log to stderr while preserving `created: true` and all existing launch-desk tests pass. | `node --test test/ownership-log.test.mjs` test 4 passes (`EISDIR` on `ownership.jsonl` returns `false` from `logOwnership`, logs stderr, and `create_thread` still returns `created: true`) and full `pnpm test` exits 0 across all 15 test suites; cold review `f2bdc088` `VERDICT: PASS`. |

## Tasks

1. **TDD RED:** Add `test/ownership-log.test.mjs` covering M1-M4 and wire it into `package.json` `scripts.test`. Observe RED before editing `src/`.
2. **Store implementation (`src/desk/store.ts`):** Add `ownershipFile`, `OwnershipRecord`, control-char/length sanitization, and `logOwnership(record)` (calling `ensureDir()`, appending mode `0o600` NDJSON, catching I/O errors cleanly).
3. **Tool wiring (`src/tools/phase2.ts`):** Add optional `owner_session_id`, `owner_agent_id`, `handoff_id`, and `report_protected` parameters to `create_thread` and call `desk.store.logOwnership(...)` immediately after `recordLaunch(...)`.
4. **Verification & Gates:** Run full `pnpm test` (including `deps-audit.test.mjs`), `review-checks.mjs`, `gitleaks`, fresh independent Cold Adversarial Review (`VERDICT: PASS`), fill Evidence cells, commit, and verify `check-contract.sh` exits `0`.
