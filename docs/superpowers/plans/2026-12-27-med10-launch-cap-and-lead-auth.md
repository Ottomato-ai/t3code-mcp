# Launch Desk Default Cap and Lead Reorder Authentication

- **Scope:** Lower the launch desk's default concurrent thread cap (`DEFAULT_CAP`) from `15` to `10` and add optional constant-time token authentication for lead queue reordering (`launch_queue_move`).

## Completion contract

Baseline: none (public fork launch desk safety hardening with new TDD regression tests).

| Mark | Requirement | Verification | Evidence |
|---|---|---|---|
| M1 | Lower `DEFAULT_CAP` from `15` to `10` in `src/desk/desk.ts` and update default-cap documentation (`src/tools/phase2.ts`, `src/desk/headroom.ts`) and default-cap tests (`test/desk-tools.test.mjs`). | `npm test` verifying `DEFAULT_CAP === 10` and `LaunchDesk.fromEnv(...)` defaults to `10` on unset/invalid `T3_LAUNCH_CAP`. | `src/desk/desk.ts:34`, `src/tools/phase2.ts:162`, `src/desk/headroom.ts:99`; `node --test test/desk-tools.test.mjs` PASS (`fromEnv: T3_LAUNCH_CAP...` verified `DEFAULT_CAP === 10` and fallback `10`) at `235ad44`. |
| M2 | Authenticate `launch_queue_move` lead reordering via optional `T3_LAUNCH_LEAD_TOKEN` or `T3_LAUNCH_LEAD_TOKEN_FILE` (`lead_token` tool parameter) using constant-time SHA-256 `timingSafeEqual`, failing closed on missing/wrong tokens or unreadable/empty token files without logging or echoing the token. | `npm test` verifying authenticated `launch_queue_move` allows valid lead token, rejects missing/wrong tokens, fails closed on unreadable/empty token files, and omits token values from `events.jsonl` and error text. | `src/desk/desk.ts:116-225,442-462`, `src/tools/desk.ts:226-243`; `node --test test/desk-tools.test.mjs` PASS (92/92 including `leadToken authenticates lead reorder without logging or echoing secrets` and `T3_LAUNCH_LEAD_TOKEN_FILE and empty/unreadable token fail closed`) at `235ad44`. |
| M3 | Add `.worktrees/` to `.gitignore` and keep full `npm test` (TypeScript build + all 15 test suites) passing with zero skipped tests and zero leaks. | `npm test` exit 0, `check-contract.sh` exit 0, `gitleaks` 0 leaks, and independent cold adversarial review PASS. | `.gitignore:4`; `pnpm test` PASS (`tsc` + all 15 suites exit 0, 0 failed, 0 skipped, including `node-pin.test.mjs` 2/2 and `deps-audit.test.mjs` 7/7) at `235ad44`. |
