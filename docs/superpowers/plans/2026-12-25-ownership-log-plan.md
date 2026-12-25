# Durable Thread Ownership Log (`ownership.jsonl`) Implementation Plan

Date: 2026-12-25
Branch: `feat/ownership-log` (base `origin/main` at `ae82b4a`)

## Completion contract

Source: Local launch-desk durability requirement for thread lifecycle tracking (`ownership.jsonl`, schema `t3code-mcp.ownership/v1`)
Baseline: taken 2026-12-25T08:25:51Z at ae82b4a: `pnpm test` exits 0 across 14 existing test files (`desk.json` trims completed history at `HISTORY_LIMIT = 200`; no `ownership.jsonl` file or `DeskStore.logOwnership` method exists; `create_thread` accepts no optional `owner_session_id`, `owner_agent_id`, `handoff_id`, or `report_protected` fields)

| Mark | Pass mark (from the spec) | Evidence |
|---|---|---|
| M1 | `DeskStore.logOwnership` appends single-line NDJSON (`schema: "t3code-mcp.ownership/v1"`, UTC ISO `at`, thread/project/workspace/lane/model/owner metadata) to `<dir>/ownership.jsonl` under owner-only directory ACL (`ensureDir()`), never trimmed at `HISTORY_LIMIT = 200`. | pending |
| M2 | `create_thread` accepts optional `owner_session_id`, `owner_agent_id`, `handoff_id`, and `report_protected` inputs (without violating `deps-audit.test.mjs` zod/v3 array/set/map guard) and writes an ownership record on every successful launch, and NEVER writes one when queued or failed. | pending |
| M3 | Hostile control/BiDi characters and oversized strings in ownership fields are stripped and clamped to bounded lengths so single-line JSONL integrity is preserved. | pending |
| M4 | Ownership log write failures never throw out of `create_thread` or trigger duplicate thread retries; they log to stderr while preserving `created: true` and all existing launch-desk tests pass. | pending |

## Tasks

1. **TDD RED:** Add `test/ownership-log.test.mjs` covering M1-M4 and wire it into `package.json` `scripts.test`. Observe RED before editing `src/`.
2. **Store implementation (`src/desk/store.ts`):** Add `ownershipFile`, `OwnershipRecord`, control-char/length sanitization, and `logOwnership(record)` (calling `ensureDir()`, appending mode `0o600` NDJSON, catching I/O errors cleanly).
3. **Tool wiring (`src/tools/phase2.ts`):** Add optional `owner_session_id`, `owner_agent_id`, `handoff_id`, and `report_protected` parameters to `create_thread` and call `desk.store.logOwnership(...)` immediately after `recordLaunch(...)`.
4. **Verification & Gates:** Run full `pnpm test` (including `deps-audit.test.mjs`), `review-checks.mjs`, `gitleaks`, fresh independent Cold Adversarial Review (`VERDICT: PASS`), fill Evidence cells, commit, and verify `check-contract.sh` exits `0`.
