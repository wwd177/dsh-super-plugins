# Phase 3A `tb3` Planner Paired Ablation (`v0.23.0`)

- **Generated At**: `2026-12-02T16:57:57.649Z`
- **Host OS**: Windows (10.0.26200)
- **Task**: `tb3-queue-scheduler-dlq` (`tb3-queue-scheduler-dlq`, baseline timeout pain-point from `v0.22.0`)
- **Locked Model**: `gpt-6.2-sol` (Planner `effort=medium`; Workers `low -> integrator medium -> escalation high`)
- **Sample Design**: `n = 5` interleaved pairs (`10` live arms, crossed AB/BA order) with `ARM_TIMEOUT_MS = 480000ms` (`480s`), `maxConcurrent = 4`, and zero omitted timeout/failed arms.

## Overall Comparison (`n = 5` Paired `tb3` Runs)

| Arm | Primary Pass | Timeouts | Mean Planner Tokens | Mean Planner Time | Mean Post-Plan Headroom | Mean Final Remaining Sec | Mean Total Tokens | Mean End-to-End Time |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `legacy_planner` | **5/5** (100.0%) | 0 | 323968 | 149.6s | 330.4s | 124.2s | 1538940 | 355.8s |
| `v0230_planner` | **4/5** (80.0%) | 0 | 375585 | 191.1s | 288.9s | 128.8s | 1360550 | 351.2s |

- **Exact Paired Sign Test (`v0230_planner` vs `legacy_planner`)**: wins=0, losses=1, ties=4, discordant=1, one-sided `p = 1`, two-sided `p = 1`.
- **Mutually-Completed Pairs Subgroup (`Pairs 1, 2, 3, 5`, `n = 4`, excluding Pair 4 early abort)**: `legacy_planner` averaged **336,168** Planner tokens (`148.9s`) / **1,566,141** total tokens (`358.8s`) vs `v0230_planner` **404,967** Planner tokens (`193.3s`, `+20.5%`) / **1,636,174** total tokens (`393.5s`, `+4.5%` tokens, `+9.7%` wall time). The lower all-5 mean total (`1,360,550`) solely reflects Pair 4 aborting at `planner_contract_failed` (`0` worker tokens) rather than an efficiency gain on completed runs.

## Per-Pair & Per-Turn Ledger

| Pair | Order | `legacy_planner` (Pass / Planner / Total / Wall / FinalRem / Turns) | `v0230_planner` (Pass / Planner / Total / Wall / FinalRem / Turns) | Failure Stage |
|---:|---|---|---|---|
| 1 | legacy_planner -> v0230_planner | PASS (2/2) / 285059 / 1603999 / 410.8s / 69.16s / t1:285059@168.8s | PASS (2/2) / 565579 / 1777277 / 369.6s / 110.4s / t1:565579@160.0s | none |
| 2 | v0230_planner -> legacy_planner | PASS (2/2) / 312891 / 1507136 / 353.8s / 126.15s / t1:312891@148.7s | PASS (2/2) / 326493 / 1594685 / 425.5s / 54.5s / t1:37334@84.9s+t2:289159@128.7s | none |
| 3 | legacy_planner -> v0230_planner | PASS (2/2) / 346778 / 1597834 / 341.2s / 138.8s / t1:346778@146.8s | PASS (2/2) / 652666 / 1889796 / 411.1s / 68.9s / t1:36825@74.6s+t2:615841@149.6s | none |
| 4 | v0230_planner -> legacy_planner | PASS (2/2) / 275170 / 1430137 / 343.9s / 136.14s / t1:275170@134.9s | FAIL (0/1) / 258057 / 258057 / 182.3s / 297.72s / t1:36918@75.3s+t2:221139@106.0s | v0230:planner_contract_failed |
| 5 | legacy_planner -> v0230_planner | PASS (2/2) / 399943 / 1555595 / 329.5s / 150.5s / t1:399943@143.4s | PASS (2/2) / 75129 / 1282937 / 367.6s / 112.39s / t1:37434@86.0s+t2:37695@84.3s | none |
