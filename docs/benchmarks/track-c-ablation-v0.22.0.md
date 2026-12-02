# Track C Single-Variable Routing & Escalation Ablation (`v0.22.0`)

- **Generated At**: `2026-12-02T13:03:25.084Z`
- **Host OS**: Windows (10.0.26200)
- **Locked Model**: `gpt-6.2-sol` (identical model across both arms)
- **Single-Variable Experimental Design**: Paired `n = 6` multi-module Track B tasks (`tb1`-`tb6` across `repo-ledger`, `repo-queue`, `repo-gateway`) with `ARM_TIMEOUT_MS = 480000ms` (`480s`), `maxConcurrent = 4`, crossed AB/BA execution order, and **identical** retry controls (`maxRetries: 1`, `retryOnVerificationFailure: true`, `checkpointResume: false`).
- **Arm Comparison**:
  - `uniform_retry`: Fixed `effort=medium` for all workers and retry attempts (`modelPolicy.strategy = "uniform"`).
  - `tiered_escalation`: Wave 0 workers start at `effort=low`, `integrator` tasks start at `effort=medium`, and verification failures automatically escalate once (`escalateOnFailureCount: 1, maxEscalations: 1`) to `effort=high`.

## Overall Comparison (`n = 6` Paired Multi-Module Tasks)

| Policy / Arm | Primary Pass | Retries Triggered | Escalations Triggered | Worker Effort Distribution (`L/M/H`) | Total Tokens (`Planner + Worker`) | End-to-End Wall Time |
|---|---:|---:|---:|---|---:|---:|
| `uniform_retry` (fixed `medium`) | **6/6** (100.0%) | 0 | 0 | 0/30/0 | 11557244 (1998135+9559109) | 2597.1s |
| `tiered_escalation` (`worker=low, integrator=medium, esc=high`) | **5/6** (83.3%) | 0 | 0 | 23/7/0 | 9434679 (2548305+6886374) | 2413.2s |

- **Paired Exact Sign Test (`tiered_escalation` vs `uniform_retry`)**: wins=0, losses=1, ties=5, discordantPairs=1, one-sided `p = 1`, two-sided `p = 1`.

## Per-Task Ablation Ledger

| Task (Files) | Order | `uniform_retry` Pass (Tests / Time / Tokens / Retries) | `tiered_escalation` Pass (Tests / Time / Tokens / Retries / Esc) | Failure Stage (if any) |
|---|---|---|---|---|
| `tb1-ledger-multi-settlement` (7) | uniform_retry -> tiered_escalation | PASS (3/3, 473.5s, 2088245 tok, r=0) | PASS (3/3, 452.9s, 1484657 tok, r=0, esc=0) | none |
| `tb2-ledger-reconcile-audit` (7) | tiered_escalation -> uniform_retry | PASS (2/2, 436.3s, 1944894 tok, r=0) | PASS (2/2, 369.8s, 1551850 tok, r=0, esc=0) | none |
| `tb3-queue-scheduler-dlq` (7) | uniform_retry -> tiered_escalation | PASS (2/2, 431.8s, 1764858 tok, r=0) | FAIL (0/1, 480.1s, 1513191 tok, r=0, esc=0) | tiered:arm_timeout |
| `tb4-queue-dag-telemetry` (7) | tiered_escalation -> uniform_retry | PASS (2/2, 413.5s, 1861955 tok, r=0) | PASS (2/2, 414.6s, 1764921 tok, r=0, esc=0) | none |
| `tb5-gateway-policy-router` (8) | uniform_retry -> tiered_escalation | PASS (2/2, 421.8s, 1862654 tok, r=0) | PASS (2/2, 356.9s, 1607374 tok, r=0, esc=0) | none |
| `tb6-gateway-cache-coalesce` (8) | tiered_escalation -> uniform_retry | PASS (2/2, 420.3s, 2034638 tok, r=0) | PASS (2/2, 339.1s, 1512686 tok, r=0, esc=0) | none |

## Methodology & Honesty Notes

- Executed live against local Codex `app-server`; hidden unit tests were generated strictly after both arms finished committing and exporting `.git`-free snapshots under `buildIsolatedTestEnv`.
- With `n = 6` paired tasks, exact sign-test significance requires near-unanimous discordant wins; token, latency, retry, and escalation counts reflect real runtime measurements on these 6 tasks without synthetic adjustment.
