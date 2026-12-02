# 3-Track External-Repo Live-Model Blind Benchmark (`v0.21.0`)

- **Generated At**: `2026-12-02T08:56:08.204Z`
- **Host OS**: Windows (10.0.26200)
- **Locked Model / Effort**: `gpt-6.2-sol` / `effort=medium` (identical across `single_agent` and `codex_superagent`)
- **Sample Design**: **n = 8** paired tasks across 3 isolated external ESM repos (`repo-ledger`, `repo-queue`, `repo-gateway`): Track A (2 small 2-file tasks -> `direct-single`) + Track B (6 multi-module 7-8 file tasks with baseline regression guards -> `multi-worker-dag`) + Track C (DSH headless probe).
- **Parity & Leakage Controls**: Exact 8-minute (`480s`) hard arm timeout, `maxConcurrent = 4` team parallelism, equal local Node self-test permission, AB / BA execution order, hidden evaluation generated strictly after both arms commit & export to `.git`-free directories via `buildIsolatedTestEnv`, zero manual rescue, full Planner (incl. replans) + Worker token & wall-clock accounting.

## Overall 3-Policy Comparison (`n = 8`)

| Policy / Arm | Primary Pass | Planner Tokens | Worker Tokens | Total Tokens | End-to-End Wall Time |
|---|---:|---:|---:|---:|---:|
| `single_agent` (always single) | **8/8** (100.0%) | 0 | 2851092 | 2851092 | 1238.3s |
| `codex_superagent` (always team, ContractSpec V1 + `contract-first`) | **5/8** (62.5%) | 2354864 | 8846873 | 11201737 | 3225.8s |
| `routed_policy` (`assessTaskTopology`: Track A->single, Track B->team) | **5/8** (62.5%) | 2140202 | 8532772 | 10672974 | 2934.5s |

## Track Breakdown & Exact Sign Tests

- **Track A (Small 2-file Coupled Tasks, n = 2)**: `single_agent` **2/2** (468181 tok, 220.8s) vs `codex_superagent` **2/2** (996944 tok, 512.1s).
- **Track B (Multi-Module 7-8 File Tasks, n = 6)**: `single_agent` **6/6** (2382911 tok, 1017.5s) vs `codex_superagent` **3/6** (10204793 tok, 2713.7s).
- **Track B Exact Sign Test (`codex_superagent` vs `single_agent`)**: wins=0, losses=3, ties=3, discordantPairs=3, one-sided `p = 1`, two-sided `p = 0.25`.
- **Overall Exact Sign Test (`codex_superagent` vs `single_agent`, n = 8)**: wins=0, losses=3, ties=5, discordantPairs=3, one-sided `p = 1`, two-sided `p = 0.25`.
- **Track C (DSH Headless Arm Probe)**: `skipped` (exit=1, wallMs=1777) — `{"type":"session","sessionId":"session-222a10d2-8c34-4c05-9547-6f8eaa054657","cwd":"<local-path>"} {"type":"status","phase":"turn_start","turn":1} {"type":"status","phase":"step_start","turn":1,"step":1} {"type":"status","phase":"step_end","turn":1,"step":1} {"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"error","error":{"message":"llm-deepseek: no API key for provider route \"deepseek-official\"; store DEEPSEEK_API_KEY through the credentials service (the web Models page writes it), or export DEEPSEEK_API_KEY in the launching environment","code":"MISSING_CREDENTIAL"}}} {"type":`.

## Per-Task Ledger

| Track | Task (Files) | Topology | Order | Single Pass (Tests / Time / Tokens) | SuperAgent Pass (Tests / Time / Tokens) | Failure Stage (if any) |
|---|---|---|---:|---|---|---|
| A | `ta1-semver-resolver` (2) | `direct-single` | single_agent -> codex_superagent | PASS (2/2, 108.2s, 250754 tok) | PASS (2/2, 256.8s, 181607+413395=595002 tok) | none |
| A | `ta2-cron-matcher` (2) | `direct-single` | codex_superagent -> single_agent | PASS (2/2, 112.6s, 217427 tok) | PASS (2/2, 255.3s, 33055+368887=401942 tok) | none |
| B | `tb1-ledger-multi-settlement` (7) | `multi-worker-dag` | single_agent -> codex_superagent | PASS (3/3, 170.0s, 371386 tok) | PASS (3/3, 467.8s, 342592+1434855=1777447 tok) | none |
| B | `tb2-ledger-reconcile-audit` (7) | `multi-worker-dag` | codex_superagent -> single_agent | PASS (2/2, 156.4s, 341353 tok) | FAIL (0/1, 480.0s, 525194+1192595=1717789 tok) | team:arm_timeout |
| B | `tb3-queue-scheduler-dlq` (7) | `multi-worker-dag` | single_agent -> codex_superagent | PASS (2/2, 141.9s, 301468 tok) | PASS (2/2, 376.8s, 262471+1440216=1702687 tok) | none |
| B | `tb4-queue-dag-telemetry` (7) | `multi-worker-dag` | codex_superagent -> single_agent | PASS (2/2, 195.2s, 417963 tok) | FAIL (0/1, 480.3s, 306242+1327906=1634148 tok) | team:arm_timeout |
| B | `tb5-gateway-policy-router` (8) | `multi-worker-dag` | single_agent -> codex_superagent | PASS (2/2, 216.6s, 496347 tok) | PASS (2/2, 428.5s, 259476+1516528=1776004 tok) | none |
| B | `tb6-gateway-cache-coalesce` (8) | `multi-worker-dag` | codex_superagent -> single_agent | PASS (2/2, 137.5s, 454394 tok) | FAIL (0/1, 480.4s, 444227+1152491=1596718 tok) | team:arm_timeout |

## Statistical Power & Honesty Disclaimer

- With `n = 8` paired tasks total (`n = 6` in Track B), non-parametric exact sign tests have limited statistical power (e.g., even 6/6 discordant Track B wins only reaches two-sided `p = 0.03125`, while 5/6 reaches one-sided `p = 0.109375`). Results document measured end-to-end reliability, routing trade-offs, and resource accounting on these external tasks rather than universal superiority claims across all codebases.
- Executed live on Windows using Codex `app-server`; `dsh_headless` was probed truthfully without mocking or fabricating missing credentials.
- Methodological disclosure: An initial pre-run at `300s` arm cap and `maxConcurrent=3` observed Wave 0 subtasks passing all verification gates (`accepted`) before hitting the `300s` critical-path wall clock (due to 4 Wave 0 modules serializing into 2 sequential batches plus Planner + Wave 1). To evaluate completion quality fairly without artificial wall-clock truncation, both arms were reset cleanly and re-run across all 8 tasks under parity `480s` (`ARM_TIMEOUT_MS`) and `maxConcurrent=4`.
