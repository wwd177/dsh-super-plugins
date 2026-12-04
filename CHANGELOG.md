# Changelog

## v0.23.2-dsh.1 (SuperAgent `1.28.2-dsh.1` / Super Teams `0.20.2-dsh.1` / Shared Core `0.22.2` / Installer Skill `1.7.2`)

Delivers `git-worktree` dual-path dependency handoff with automatic snapshot-import rework diagnostics, closes all remaining pre-publish cancellation & itemized criteria-matching security/completeness gaps, and introduces early `goalCriteria` freezing plus full telemetry/budget-separation workbench UX:

- **Batch 1A — Dual-Path Dependency Handoff & Snapshot Import Self-Healing (`engine.mjs`, `git-worktree.mjs`)**:
  - In `git-worktree` mode, verifies upstream artifacts against `attemptStartCommit` via `listCommitFiles`, emitting both production-importable `repoPath` / `importHint` (relativized cleanly for nested directories and disambiguated across multi-parent collisions) and verification-only `snapshotPath`, while keeping `isolated` mode snapshot-only.
  - Detects mistaken `dependencies/<id>/artifacts/...` imports via `diagnoseSnapshotImportFailure` across completion, host dispatch failures, `control('resume')`, and `rework`, injecting structured `snapshotImportDiagnostic` guidance into `reworkPriorFailures` and the task detail card.
- **Batch 1B — Pre-Publish `TEAM_CANCELLED` Guards, Itemized Criteria & P2 Audit Fixes (`delivery-service.mjs`, `remote-delivery.mjs`, `goal-criteria.mjs`, `budget-guard.mjs`, `engine.mjs`, `dsh-adapter.mjs`, `verification.mjs`)**:
  - Rejects `mergeTeam`, `createCandidate`, `approveCandidate`, `publishCandidateLocal` (preserving idempotent replay for already-published receipts), `pushCandidateRemote`, and `createPullRequestIdempotent` with `TEAM_CANCELLED` (`409`) when a team is cancelled, and releases the cancel lock cleanly right after `_saveTeam`.
  - Tightens `goal-criteria.mjs` & `delivery-service.mjs`: prevents arbitrary named `integrationCheck.id` values from satisfying generic integration criteria; requires intersection matching on `{taskId, checkId, checkSpec}` and preserves verified `checks[].id`; enforces unit/numeric boundaries (`30s` != `130s`, `30 秒` == `30s`); decomposes composite criteria (e.g., CSV vs PDF) so missing items surface individually; scopes human signoffs to exact `(candidateId, criteriaRevision)`; prevents `parseCriteriaLines` substring auto-binding; handles nested `usage.total` in `budget-guard.mjs`; and orders write tool events before token-usage events inside `dsh-adapter.mjs`.
- **Batch 2 — Early Criteria Freeze & Telemetry/Budget Separation UX (`engine.mjs`, `overview.mjs`, `definitions.mjs`, `runtime.mjs`, `dsh-http.mjs`, `telemetry.mjs`, `delivery-panel-shared.js`, `public/app.js`)**:
  - Supports optional `goalCriteria` (including `taskKey` binding) directly inside `createTeam` / `prepare` and `/api/teams/plan`, rendering prep-phase live criterion-to-task/check mapping and the 4-stage `buildDeliveryTimeline` without extra round-trips.
  - Separates configured budget limits (`预算：未设置`) from observed consumption via `telemetry`, `getTeam`, `get`, `buildTaskAttemptHistory`, `formatGovernanceSummary`, and `summarizeTaskAttempts` (showing task count, attempt count, total tokens, wall-to-acceptance time, critical-path estimate, decision wait time, and per-attempt failure/duration details).

## v0.23.1-dsh.1 (SuperAgent `1.28.1-dsh.1` / Super Teams `0.20.1-dsh.1` / Shared Core `0.22.1` / Installer Skill `1.7.1`)

Fixes all 16 verified audit defects across Shared Core, DSH runtime, host adapter, HTTP/client workbench sync, recovery scheduling, telemetry accuracy, and backup restoration while maintaining the strict 8-tool surface (`primaryToolSchemas`) and cross-host byte parity:

- **Shared Core `0.22.1` (`goal-criteria.mjs`, `delivery-panel-shared.js`, `git-worktree.mjs`, `delivery-service.mjs`, `repo-map.mjs`, `telemetry.mjs`)**:
  - **Delivery Completeness & Custom Integration Check Continuity**: Re-validates live in-flight and unaccepted team tasks inside `createCandidate`'s SQLite transaction (rolling back orphan `pinRef` via `deleteCandidatePinRef` on error), adds a `beforePublish` scope check inside `runTeamMerge` immediately prior to `publishFrozenCandidateRef` so concurrent tasks appended during merge/candidate creation never publish as a silent full delivery, blocks `approveCandidate` and `publishCandidateLocal` with `INCOMPLETE_TEAM_DELIVERY` (`omittedTasks`) for non-partial candidates while allowing `existingPublished` idempotent replays (with persisted `goalPassed` receipt), and preserves caller-provided `integrationCheck.id` across `git-worktree.mjs` and `_buildCheckEvidence`.
  - **Goal Criteria & Workbench Criteria Binding Accuracy**: Removes the cyclic fallback (`|| pool[idx % pool.length]`) in `parseCriteriaLines` so unmatched lines fall back to `human_signoff` rather than falsely binding unrelated tasks; restricts numeric list-prefix stripping in `extractRequirementSegments` so numeric-leading requirements (e.g., `30 秒后提醒`, `60 秒后提醒`, `v3.14`) are never merged; fails closed (`INVALID_DISPOSITION_CRITERION`) when `merged_into_criterion` targets a nonexistent `criterionId` inside `buildCriteriaDraft` and `evaluateGoalCriteria`.
  - **Bounded BFS Git-Tree `repo-map.mjs` & Null-Safe Telemetry (`telemetry.mjs`)**: Replaces unbounded recursive `git ls-tree -r` with level-order bounded BFS (`git ls-tree -l -z`, max 250 calls, 64 MiB buffer) that fails closed (`REPO_MAP_INVALID_BASE_COMMIT` / `REPO_MAP_GIT_TREE_FAILED`) with zero working-tree leakage; tracks per-dimension known counts so omitted usage stays `null` instead of `0`; preserves explicit `executionRole: 'worker'` even when `dependsOn` is non-empty.
- **DSH Runtime, Adapter, Workbench Sync & Engine Recovery (`runtime.mjs`, `definitions.mjs`, `dist/tool-schemas.mjs`, `dsh-adapter.mjs`, `dsh-http.mjs`, `client.js`, `verification.mjs`, `engine.mjs`)**:
  - **Chat Session Binding & Workbench Cursor Reset**: `engine_submit` injects caller `rootSessionId` only when `!a.teamId` so appending tasks to an existing team from Chat B stays bound to Creator Chat A until explicit `rebind_session`; adds `instanceId` and `reset: true` cursor recovery to `/api/changes` + `client.js` immediate `?since=0` catch-up polling after backend restarts.
  - **Scheduling, Recovery, Watchdog & Adapter Accounting**: Catches verification errors inside `control('resume')` into a reworkable/retryable `failed` state, preserves `pausedRetrySchedule` queued retries across `pause`/`resume`, passes `watchdog.onUsage(result.usage)` at completion, maps `'aborted'`/`'interrupted'` cleanly in `mapStopReasonToTerminalStatus`, keeps omitted DSH `cachedInputTokens` as `null`, and emits incremental `thread/tokenUsage/updated` notifications for live token-burn watchdog tracking.

## v0.23.0-dsh.1 (SuperAgent `1.28.0-dsh.1` / Super Teams `0.20.0-dsh.1` / Shared Core `0.22.0` / Installer Skill `1.7.0`)

Completes Phase 3A multi-phase telemetry, bounded static repo mapping, planner convergence guardrails, pure-observational stall watchdog, and paired live-model validation:

- **Shared Core `0.22.0` (`telemetry.mjs`, `repo-map.mjs`, `planner-guard.mjs`, `stall-watchdog.mjs`, `topology-router.mjs`, `action-registry.mjs`)**:
  - Adds four-phase execution timing telemetry (`queueMs`, `prepMs`, `turnMs`, `verifyMs`), true DAG critical-path computation (`computeCriticalPathMs`), sync host-event write accounting (`eventLogStats.count` / `syncWriteMs` / `maxSyncWriteMs`), and null-safe token cache usage (`normalizeTokenUsage` returning `known: false / null` whenever usage fields are absent, never fabricating `0`).
  - Adds bounded static repository mapping (`buildRepoMap`, `<= 4096B`, multi-package entrypoint coverage, symlink-safe boundary enforcement), planner fingerprinting/reservation gates (`planner-guard.mjs`), calibrated topology routing (`calibrationMode: 'calibrated'` alongside default-compatible `'default'`), and purely observational stall detection (`createStallWatchdog` + fail-closed `canAutoEscalateOnStall` rejecting `stopCertified !== true`).
- **Engine, Schema Bundle & Runtime Exposure (`engine.mjs`, `context.mjs`, `definitions.mjs`, `runtime.mjs`, `dsh-http.mjs`, `dist/tool-schemas.mjs`)**:
  - Wires `prefixCacheMode: 'legacy' | 'stable-first'` and `autoRepoMap` onto `createTeam`, records four-phase timings and `stall-watchdog-alert` events without auto-interruption, and exposes `engine_team(action='telemetry' | 'repo_map')` plus HTTP `GET /api/teams/:id/telemetry` & `/repo-map` while preserving the exact 8 top-level tools (`primaryToolSchemas`).
- **Phase 3A Empirical Paired Validation (`docs/benchmarks/phase3a-prefix-cache-v0.23.0.md`, `docs/benchmarks/phase3a-planner-tb3-v0.23.0.md`)**:
  - **Prefix Cache 10× (`gpt-6.2-sol`, 10 AB/BA isolated namespace pairs)** + DSH Headless Probe (`usage.known=false`, `skipped` on missing local key): `stable-first` lifted static prefix overlap from `170B (1.5%)` to `11,131B (97.7%)`, while fresh first-turn Worker-2 cache hit rate measured `22.0%` (`76,800 / 349,209`) vs `legacy` `22.7%` (`79,104 / 348,976`, `-0.70pp`, pair W/L/T `4/5/1`); failing pre-registered `>= +20pp` and `>= 5%` thresholds, default `prefixCacheMode` remains conservatively `'legacy'`.
  - **`tb3` Planner 5× Paired Ablation (`tb3-queue-scheduler-dlq`, `gpt-6.2-sol`, `480s` cap)**: `legacy_planner` passed **5/5 (100.0%, `0` timeouts, mean Planner `323,968` tok / `149.6s`, mean total `1,538,940` tok / `355.8s`, mean final headroom `124.2s`)** vs `v0230_planner` **4/5 (80.0%, Pair 4 `planner_contract_failed`, `0` timeouts, mean Planner `375,585` tok / `191.1s`, mean total `1,360,550` tok / `351.2s`, mean final headroom `128.8s`, exact sign test `wins=0, losses=1, ties=4, p=1`)**; across the **4 mutually-completed pairs (`Pairs 1, 2, 3, 5`)**, `legacy_planner` averaged `1,566,141` total tok / `336,168` Planner / `358.8s` vs `v0230_planner` `1,636,174` total tok (`+4.5%`) / `404,967` Planner (`+20.5%`) / `393.5s` (`+9.7%`), confirming Pair 4 early abort caused the lower 5-pair total mean and validating retaining the default planner path.

## v0.22.0-dsh.1 (SuperAgent `1.27.0-dsh.1` / Super Teams `0.19.0-dsh.1` / Shared Core `0.21.0` / Installer Skill `1.6.0`)

Completes Phase 2 reliability, transactional attempt fencing, safe checkpoint resumption, configurable cost-aware model routing, and Track C live-model single-variable ablation benchmarking:

- **Shared Core `0.21.0` Fencing, Budget Commit, Routing & Worktree Accel (`attempt-fencing.mjs`, `budget-guard.mjs`, `model-routing.mjs`, `worktree-accel.mjs`, `delivery-service.mjs`, `git-worktree.mjs`)**:
  - Adds transactional attempt fencing (`assertFencingMatch`, `attemptGeneration`, `attemptPreimageHash`, `artifactDigest`) and structured redacted failure classification (`<= 1500B`).
  - Fixes `BudgetGuard.reserveAttemptInTx(..., { returnBlock: true })` so `frozenReason = 'budget_exceeded:attempts'` commits in SQLite before throwing `BUDGET_EXCEEDED_ATTEMPTS`, preventing budget counter loss and orphan worktree leaks.
  - Adds configurable tiered model routing policy (`model-routing.mjs`) and dual-root `[workspaces, wt-pools]` worktree acceleration/cleanup helpers (`worktree-accel.mjs`).
- **Engine Single-Tx Dispatch, Checkpoint Resume & Inspection Projection (`engine.mjs`, `verification.mjs`, `dsh-http.mjs`, `overview.mjs`, `definitions.mjs`, `runtime.mjs`, `dist/tool-schemas.mjs`)**:
  - Combines dispatch candidate selection and budget attempt reservation inside a single SQLite transaction in `_pump`, guarantees `_cleanupAttemptTempDirs` in `_dispatch` `finally`, enforces `assertFencingMatch` + dual-root `[workspaces, wt-pools]` worktree cleanup across `accept` and `SESSION_UNAVAILABLE` abort paths, and fixes `retryOnVerificationFailure` team inheritance and paused-team `rework` resume (`control('resume')`).
  - Projects `attemptGeneration`, `attemptPreimageHash`, and `artifactDigest` into `buildInspection` (`overview.mjs`), rebuilds zero-dependency `dist/tool-schemas.mjs`, and preserves the exact 8 top-level tools (`primaryToolSchemas`).
- **Track C Live-Model Single-Variable Ablation (`docs/benchmarks/track-c-ablation-v0.22.0.md`)**:
  - Evaluates `uniform_retry` vs `tiered_escalation` under strict single-variable control (`gpt-6.2-sol`, `tb1`–`tb6`, AB/BA rotation): `uniform_retry` passes **6/6 (100.0%)** (`11,557,244` tokens, `2597.1s`), while `tiered_escalation` passes **5/6 (83.3%)** (`9,434,679` tokens, **-28.0% worker tokens / -18.4% total tokens**, `2413.2s` / **-7.1% wall time**, with `tb3-queue-scheduler-dlq` hitting `tiered:arm_timeout` at `480.1s`; paired exact sign test `wins=0, losses=1, ties=5`, `two-sided p=1`).

## v0.21.0-dsh.1 (SuperAgent `1.26.0-dsh.1` / Super Teams `0.18.0-dsh.1` / Shared Core `0.20.0` / Installer Skill `1.5.0`)

Completes Phase 1 reliability, progressive tool disclosure, safe contract-first context slicing, one-click preflight UX, and 3-track live blind benchmarking:

- **Shared Core `0.20.0` ContractSpec V1 & Topology Routing (`contract-spec.mjs`, `topology-router.mjs`, `action-registry.mjs`, `ui/delivery-panel-shared.js`, `sync-core.mjs`)**:
  - Adds structured `ContractSpec V1` static + cross-task partial-order validation (`A -> B -> C` supported cleanly; concurrent same-file exports and unordered read-before/concurrent-write conflicts blocked fail-closed; `strictContracts` rejects shallow `file_exists`-only checks).
  - Adds deterministic `assessTaskTopology` (`direct-single`, `lean-pipeline`, `multi-worker-dag`) respecting disjoint write scopes, contract slicing, context byte estimates, and `maxConcurrent` fallback.
  - Consolidates all 40/41 host actions into `ActionRegistry` with compact `engine_team` schema summaries, `describe_action` progressive disclosure, host capability isolation (`rebind_session` gated to `dsh`), and backward-compatible payload checks.
  - Extracts pure candidate/goal/governance UI helpers into `delivery-panel-shared.js` synced byte-for-byte with SHA-256 locks and symlink/junction verification (`sync-core.mjs --check`).
- **Engine Contract Serialization, Safe Slicing & Tool Bundle (`engine.mjs`, `context.mjs`, `definitions.mjs`, `runtime.mjs`, `dsh-http.mjs`, `dist/tool-schemas.mjs`)**:
  - Wraps task `submit()` contract/graph verification inside SQLite `BEGIN IMMEDIATE` transactions.
  - Adds `contextSliceMode: "contract-first"`, capping non-critical `kind: "document"` excerpts at 512 UTF-8 bytes while preserving `critical: true` and `kind: "ruling"` verbatim (`CONTEXT_BUDGET_EXCEEDED` on critical overflow).
  - Keeps exact 8 top-level tools (`primaryToolSchemas`) bundled zero-dep in `dist/tool-schemas.mjs` with `POST /api/topology/assess` and `/delivery-panel-shared.js` workbench routes.
- **One-Click UX, CI Gates & 3-Track Benchmark (`scripts/install.mjs`, `scripts/ci-local-gate.mjs`, `docs/ci-workflow.example.yml`, `docs/benchmarks/live-benchmark-v0.21.0.md`)**:
  - Adds strictly read-only `--preflight` and `--doctor` modes across `install.mjs`, `install.ps1`, and `install.sh` reading real on-disk installed versions and auditing links before any write.
  - Adds reproducible `npm run ci:local` (`scripts/ci-local-gate.mjs`), upgrades `docs/ci-workflow.example.yml`, and records honest 3-track live-model benchmark findings at [`docs/benchmarks/live-benchmark-v0.21.0.md`](docs/benchmarks/live-benchmark-v0.21.0.md).

## v0.20.4-dsh.1 (SuperAgent `1.25.4-dsh.1` / Super Teams `0.17.4-dsh.1` / Shared Core `0.19.3` / Installer Skill `1.4.0`)

Completes Phase 0 security boundary isolation, baseline edge-case closures, documentation drift prevention, and clean-package verification across both hosts:

- **Shared Core `0.19.3` Zero-Inheritance Credential Boundary & Candidate Guards (`process-isolation.mjs`, `env-recipe.mjs`, `delivery-service.mjs`)**:
  - Adds `isSecretEnvKey`, `collectHostSecretValues`, `redactSecretsInText`, and `redactSecretsInBuffer` covering `DEEPSEEK_*`, `OPENAI_*`, `ANTHROPIC_*`, GitHub/NPM/Cloud tokens, and sensitive suffixes (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_CREDENTIAL`).
  - Hardens `buildIsolatedTestEnv` to reject (`SECRET_ENV_FORBIDDEN`) or strip secret keys even when passed via `extraEnv`, blocks secret `envVars` in `approveEnvRecipe`, and redacts worktree service failure logs.
  - Fixes `createCandidate` in both `delivery-service.mjs` and `engine.mjs` so explicit `taskIds: []` throws `EMPTY_TASK_SELECTION` instead of silently expanding to all accepted team tasks.
- **Engine & Verification Redaction (`verification.mjs`, `engine.mjs`)**:
  - Passes `extraEnv` cleanly through `buildIsolatedTestEnv`, redacts verification stdout/stderr evidence files, previews, and error messages, and scrubs secrets before persisting `task.error`/`task.runtimeError` or assembling `rework()` prompt context packets.
- **Documentation Anti-Drift & Clean Package CI (`verify-release-manifest.mjs`, `verify-clean-package.mjs`, `docs/ci-workflow.example.yml`, `README*.md`)**:
  - Updates benchmark links in `README.md` and `README.en.md` to `docs/benchmarks/live-benchmark-v0.20.1.md`, adds automated relative-link and latest-benchmark anti-drift checks to `verify-release-manifest.mjs` and `build-release.mjs`, and adds isolated clean-directory package testing in `scripts/verify-clean-package.mjs` and the reference 3-OS GitHub Actions workflow.

## v0.20.3-dsh.1 (SuperAgent `1.25.3-dsh.1` / Super Teams `0.17.3-dsh.1` / Shared Core `0.19.2` / Installer Skill `1.4.0`)

Completes a full dual-ecosystem bug hunt, security hardening, and reliability polish across Shared Core `0.19.2`, DSH Engine/Adapter/HTTP/UI, and cross-platform installer:

- **Shared Core `0.19.2`**: Fixes case-insensitive Windows `Path` inheritance in isolated test environments, enforces `git-worktree` explicit `expectedOldOid` validation and conflict-free preview refs, hardens GitHub slug/SHA validation and `checksSummary` pending/failing gating in `effectiveGoalPassed`, commits `budget_exceeded:attempts` before throwing, blocks concurrent `pending_remote` pushes while adding read-only `ls-remote` push reconciliation, and prevents duplicate PR failure event IDs (`-r2`, `-r3`).
- **Engine, Adapter & HTTP (`engine.mjs`, `store.mjs`, `delivery-export.mjs`, `verification.mjs`, `dsh-http.mjs`, `dsh-adapter.mjs`)**:
  - Includes normalized `budget` and `allowedRemoteRepos` in `createTeam` idempotency fingerprint and commits initial budget inside the same SQLite transaction; adds budget preflight before worktree creation (zero orphan worktrees); enforces deterministic duration watchdog outcome (`status: 'failed'` when local PIDs verified dead vs `'unknown'` with retained slot and `willAutoRetry: false` when uncertified); releases slots on `resolveUnresolved`; clears stale attempt fields on `rework`; caps `refusal_log` at 500 rows with bounded payloads; orders revision tasks after referenced candidate tasks in `mergeTeam`.
  - Uses `realpath(os.tmpdir())` and excludes volatile live activity/budget counters from delivery export fingerprints; hardens `dotnet` and `npm` `command_test` flags and cmd metacharacters.
  - Maps missing PR write transport on `/api/teams/:id/remote/pr-create` to HTTP `501` (`REMOTE_PR_TRANSPORT_UNAVAILABLE`), destroys timed-out JSON request streams cleanly, enforces origin checks in fenced mode, caps `dsh-adapter` model cache without caching fallbacks, and adds close/callback guards in `start()`.
- **Workbench UI, Tool Schemas & Installer (`definitions.mjs`, `runtime.mjs`, `dist/tool-schemas.mjs`, `public/app.js`, `scripts/install.mjs`)**:
  - Preserves exact 8 top-level tools while adding `headSha` and `resolveAction` to `engine_team` and `expectedOldOid` forwarding on `candidate_publish_local`; rebuilds zero-dependency `dist/tool-schemas.mjs`.
  - Submits initial create-team budget atomically, preserves `maxInFlight`/`sameErrorBreakerThreshold` on budget save, prevents auto-injecting chat `sessionId` onto team `/tasks` mutations, hardens `startChangesPoll` baseline/concurrency, and cleanly detaches `matchMedia`/DOM theme listeners on unmount.
  - Validates safe single-segment `--profile`, rejects stray files during `--verify`, checks/removes junctions/symlinks inside `syncPlainTreeInPlace`, falls back on `EXDEV`, unconditionally restores backed-up skills on rollback, and uses retry removal during uninstall.

## v0.20.2-dsh.1 (SuperAgent `1.25.2-dsh.1` / Super Teams `0.17.2-dsh.1` / Shared Core `0.19.1` / Installer Skill `1.4.0`)

Fixes DeepSeek Harness Desktop (`dsh-app://app/`) workbench loading failures caused by a Cordis service-injection startup race and hardens desktop asset/ZIP delivery:

- **Cordis Strict-Proxy Injection & Startup Order Fix (`index.js`, `runtime.mjs`, `dsh-http.mjs`)**:
  - Replaces unguarded direct property reads (`ctx.connection`, `ctx.profileContext`, `ctx.subagents`, `ctx.workingDirectory`, `ctx.logger`) with `safeGetCordisService` / `safeCordisWarn`, preventing `Error: cannot get property "connection" without inject` crashes inside real `@deepseek-ai/cordis` when `webServer` initializes before `connection`.
  - Changes workbench HTTP registration from `ctx.inject(['webServer'], ...)` to `ctx.inject(['webServer', 'connection'], ...)` with synchronous `/superagent-engine` route registration, dynamic `router.setFence(...)` / `runtime.bindConnection(...)` binding, fail-closed `connection.requestRejection(req)` enforcement during engine warm-up, and leak-free `engine.close()` cleanup on startup failure.
- **Electron `Content-Length` Header Compatibility for Delivery ZIP (`delivery-export.mjs`, `public/delivery-download.js`)**:
  - Adds `X-Delivery-Bytes` alongside `Content-Length` / `X-Delivery-SHA256` and updates `fetchDelivery` to validate consistency when both exist while falling back cleanly to `X-Delivery-Bytes` when Electron `forwardWebRequest` strips `Content-Length`.
- **Client Workbench Response Verification & Retry (`client.js`, `tests/v0202-dsh-desktop-workbench.test.mjs`, `tests/verify-native.mjs`)**:
  - Verifies `style.css` / `template.html` HTTP status and non-HTML MIME type before dynamic module import, adds automatic cold-start cache-busting retries (`?retry=...`) and a manual「重新加载」button, and adds native reverse-order Cordis + strict-proxy + Electron ZIP header-stripping regression tests.
- **Windows Live-Upgrade Resilience (`scripts/install.mjs`)**:
  - Moves skill staging directories out of the watched `~/.dsh/skills` tree, adds bounded retry/in-place sync fallback for `EPERM`/`EBUSY`/`EACCES` directory watcher locks while DeepSeek Harness is running, and restores backed-up skills on rollback.

## v0.20.1-dsh.1 (SuperAgent `1.25.1-dsh.1` / Super Teams `0.17.1-dsh.1` / Shared Core `0.19.1` / Installer Skill `1.4.0`)

Adds fail-closed multi-wave delivery completeness enforcement across both hosts and records updated live-model blind benchmark results after fixing Wave-2 dependency loop completion:

- **Fail-Closed Multi-Wave Delivery Completeness Gate (`engine.mjs`, `dsh-http.mjs`, `definitions.mjs`, `runtime.mjs`, `public/app.js`)**:
  - Adds `_analyzeTeamDeliveryCompleteness(teamId)` distinguishing in-flight/unresolved executions (`TEAM_EXECUTION_IN_FLIGHT`) from unaccepted/missing downstream deliverables (`INCOMPLETE_TEAM_DELIVERY`).
  - `mergeTeam({ apply: false })` surfaces `isPartial`, `readyForDelivery`, `deliveryBlockReason`, `unacceptedTasks`, and `missingDownstreamTasks`.
  - `mergeTeam({ apply: true })` and default full-team `createCandidate()` (without explicit `taskIds`) refuse HTTP 409 (`TEAM_EXECUTION_IN_FLIGHT`) unconditionally when tasks are executing/unresolved, and refuse HTTP 409 (`INCOMPLETE_TEAM_DELIVERY`) when unaccepted tasks remain unless callers explicitly pass `allowPartial: true` while idle (or pass explicit `taskIds` on `candidate_create`), preserving the exact 8-tool contract (`allowPartial` boolean added on `engine_team`).
- **Updated External-Repo Live Blind Benchmark (`docs/benchmarks/live-benchmark-v0.20.1.md`)**:
  - Re-runs the fixed-harness external-repo screening benchmark (`gpt-6.2-sol`, `effort=medium`, `n=4`), confirming complete Wave-1 + Wave-2 integration delivery (eliminating all `ERR_MODULE_NOT_FOUND` failures) while documenting genuine honest task pass deltas and live `TEAM_EXECUTION_IN_FLIGHT` partial-merge blocking.

## v0.20.0-dsh.1 (SuperAgent `1.25.0-dsh.1` / Super Teams `0.17.0-dsh.1` / Shared Core `0.19.1` / Installer Skill `1.4.0`)

Hardens installer lock coordination, control-plane session semantics, bounded auto-recovery loops, and manual slot resolution across both hosts (real host regressions verified on Windows; POSIX installer/process-birth logic implemented and script-ready pending live macOS/Linux execution):

- **SQLite Lock Guard, Live-PID Safety & Profile-Only Purge (`scripts/install.mjs`)**:
  - Coordinates installs/uninstalls per canonical physical `dshHome` via `.dsh-super-plugins.lock-guard.sqlite` (`PRAGMA busy_timeout = 1500; BEGIN EXCLUSIVE`) with precomputed cross-platform `getProcessBirth(pid)` (Win32 ticks, Linux `/proc/<pid>/stat` field 22, macOS `ps -o lstart=`), eliminating the unsafe `ageMs > 60000` live-PID eviction and treating unverifiable live birth fail-closed as alive (`DSH_LOCK_WAIT_MS` default `30000`, unlock nonce checked inside the guard DB).
  - Replaces synchronous blocking CLI execution with async `runDshCli` (`DSH_CLI_TIMEOUT_MS` default `120000`) and full process-tree cleanup (`taskkill /T /F` / `-pid` `SIGKILL`), rolls back fresh `stageRoot` on initial install failure when no sibling profile references exist, and scopes `--uninstall --purge-data` strictly to the target profile directory while preserving legacy `<dshHome>/plugin-data/dsh-super-teams`.
- **Control-Plane Session Affinity & Error Preservation (`dsh-http.mjs`, `engine.mjs`)**:
  - Enforces online session preflight (`onlyIfUnbound: true, verifyOnline: true`) on `POST /api/teams/:id/control` specifically when `action === 'resume'` with `sessionId` (propagating errors cleanly), while keeping `pause`/`cancel` offline-safe.
  - Fixes `_pump()` secondary `preflightSession` failure & catch handling so offline sessions record `blockReason: 'session-unavailable'` and `blockCode: 'SESSION_UNAVAILABLE'`.
- **Bounded Auto-Recovery & `expectedAttemptId`-Pinned Manual Release (`engine.mjs`, `dsh-http.mjs`, `overview.mjs`, `definitions.mjs`, `runtime.mjs`, `recovery-guidance.mjs`)**:
  - Adds `MAX_AUTO_RECOVERY_TRIES = 12` persisted per `attemptId` across restarts, sets `recoveryTerminal` (`stopCertified: false`) immediately on matched `turn.status === 'interrupted'`, halts background polling, guards post-`await` writes against close/attempt swaps, exposes `status().exhaustedReconciliations` while excluding stopped tasks from `nextRecoveryAt`, and surfaces conditional `manualRelease` guidance.
  - Adds `resolve_unresolved` + optional `expectedAttemptId` to `engine_control` (preserving the exact 8-tool contract), `POST /api/tasks/:id/resolve-unresolved`, and `overview.mjs` (`unresolvedResolution`, pruned first under tight byte budgets).
- **Live External-Repo Blind Benchmark (`docs/benchmarks/live-benchmark-v0.20.0.md`)**:
  - Documents real-model external-repo blind screening methodology and observed Windows results (preserving honest sample boundaries).

## v0.19.1-dsh.1 (SuperAgent `1.24.1-dsh.1` / Super Teams `0.16.1-dsh.1` / Shared Core `0.19.1` / Installer Skill `1.3.1`)

Addresses multi-profile installation safety, strict multi-chat dispatch affinity, graph-exact critical path scheduling, Windows `MAX_PATH` isolation hardening, and 100% release manifest consistency across both hosts:

- **Multi-Profile Reference-Safe & Locked Installer/Uninstaller (`scripts/install.mjs`)**:
  - Serializes installs and uninstalls per canonical physical `dshHome` via `.dsh-super-plugins.lock` (`wx` + PID/nonce ownership + stale lock cleanup).
  - Fail-closed scan across `<dshHome>/profiles/*` using filesystem object identity (`dev:ino` + `realpath`), ancestor symlink/junction checks, `node_modules/@local/dsh-super*` detection, and strict manifest JSON validation: preserves shared `skills/` and `local-packages/dsh-super-plugins` whenever any sibling profile references the plugins or has an unreadable/corrupt manifest (`sharedAssetsPreserved: true`).
- **Strict Multi-Chat Session Affinity & Transactional Rebind (`dsh-adapter.mjs`, `engine.mjs`, `dsh-http.mjs`, `runtime.mjs`, `definitions.mjs`)**:
  - Removes silent fallback to `preferredSessionId` or `_liveRoots().at(-1)` whenever a task or team is bound to an explicit chat session (`resolveRootAgent` / `preflightSession`). Refuses dispatching into another online chat, avoids reserving budget or leaving orphan attempt directories, and prevents `models()` / `sessionSnapshot()` from leaking another chat's route selection when the bound chat is offline.
  - Prevents background UI/sidebar `control` or `engine_workspace` calls from silently hijacking an already-bound team (`onlyIfUnbound: true`).
  - Adds `engine_team({ action: 'rebind_session', teamId })` and `POST /api/teams/:id/rebind-session` (preserving the 8-tool contract) with atomic `REBIND_CONFLICT` guards against in-flight/unresolved executions and automatic wakeup of inherited `blocked(session-unavailable)` tasks.
- **Exact Active-Subgraph Critical Path Scheduling (`scheduler.mjs` on Codex & DSH)**:
  - Computes a monotonic fixed point `schedulableActive` seeded from `accepted` tasks over raw dependencies, strictly restricting `computeCritical`, `computeDownstream`, `maxCriticalWeight`, `criticalPathIds`, `scopeOverlaps`, and `remainingTasks` to active unblocked tasks along direct original edges (`cancelled`/`abandoned` nodes, downstream deadlocked tasks, and transitive bridges across intermediate `accepted` nodes are excluded cleanly).
- **Windows Deep-Path Isolation Hardening (`core/src/process-isolation.mjs`, `core/src/env-recipe.mjs`, `verification.mjs`)**:
  - Moves ephemeral verification tmp/home roots out of nested `attempts/<uuid>/<uuid>` directories into short `os.tmpdir()` prefixes (`sa-v-*` / `sa-h-*`) with length-budget guards (`AppData\Roaming` & `.gitconfig.lock`), 48-bit hex short evidence log names with `EEXIST` retry, automatic mid-init rollback, and `cleanup()` hooks in both `verification.mjs` and `WorktreeEnvManager`.
- **100% Release Manifest & Line-Ending Parity (`.gitattributes`, `build-release.mjs`, `scripts/verify-release-manifest.mjs`, `docs/ci-workflow.example.yml`)**:
  - Enforces LF line endings via `.gitattributes`, normalizes text files before generating `SHA256SUMS.json`, relocates the reference CI workflow template to `docs/ci-workflow.example.yml`, adds `scripts/verify-release-manifest.mjs` proving 100% SHA-256 identity across `HEAD` git blobs, working tree, ZIP archive, and remote ref, and clarifies deterministic fixture scope for the 18-run `v0.20` benchmark screening test.

## v0.19.0-dsh.1 (SuperAgent `1.24.0-dsh.1` / Super Teams `0.16.0-dsh.1` / Shared Core `0.19.0` / Installer Skill `1.3.0`)

Hardens execution security isolation, transactional budget/breaker control, lease-checked remote Git/PR delivery, per-worktree environment recipes, and full UI E2E verification across both hosts on the byte-identical shared `engine-core 0.19.0`:

- **Verification Child Isolation, Process-Tree Termination & Truthful Host Posture (`core/src/process-isolation.mjs`)**:
  - `buildIsolatedTestEnv` strips secret/credential env vars and redirects `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `GH_CONFIG_DIR`, `GIT_CONFIG_GLOBAL`, and `NPM_CONFIG_USERCONFIG` into ephemeral per-run roots; verified by canary leak checks across live child processes.
  - `killProcessTree` terminates entire parent+descendant trees across Windows (`taskkill /T /F`) and POSIX process groups (`-pid`).
  - `probeHostIsolationPosture` truthfully reports `env_and_config_isolated_same_os_user` vs `os_account_isolated` alongside live host toolchain checks.
- **Transactional Budget Guard & Breaker Control (`core/src/budget-guard.mjs`)**:
  - Atomic SQLite CAS reservation for hard attempt limits (`maxTeamAttempts`) and concurrency (`maxInFlight`), preventing dual-worker overspend races.
  - Monotonic idempotent per-`(attemptId, threadId)` token snapshot tracking (`maxTeamTokensSoft` soft pause with `inFlightExposureAtBreach`), hard `maxTaskDurationMs` watchdog kills, and `sameErrorBreakerThreshold` pause preservation (`_writeChange` preserves `blockReason: 'same_error_breaker'`).
- **Authorized Remote Delivery & Recovery (`core/src/remote-delivery.mjs`)**:
  - Strict `allowedRemoteRepos` allowlist checks, failed verification candidates (`status === 'verification_failed'`) blocked from approval (`CANDIDATE_VERIFICATION_FAILED`), and transactional mutual exclusion between `revokeApproval` and publish.
  - Remote branch push enforces `--force-with-lease=<ref>:<expectedOldOid>` (rejecting ancestor rewinds and freezing streams to `frozen_external_drift`) plus `resolveExternalDrift`, lost-receipt idempotent draft PR recovery (`reconcileRemoteIntents` / `resolveUnknownPrIntent`), and single active revision reuse per `(deliveryStreamId, candidateId)` across distinct remote failure signatures.
- **Repo Environment Recipes, Concurrent Worktree Services & Blind Benchmark (`core/src/env-recipe.mjs`, `core/src/bench-harness.mjs`)**:
  - Read-only `probeRepoEnvironment` (`autoSelected: false`), explicitly approved `recipeHash` persistence, isolated dynamic-port `WorktreeEnvManager` service lifecycle, and 6-task × 3-arm screening benchmark harness with exact one-sided binomial sign test.
- **Workbench UI & Headless Chromium E2E Coverage**:
  - Upgraded both Codex and DSH workbenches with candidate selector auto-clearing `selectedApprovalId` on switch, decoupled approve/revoke/publish/revise actions, criteria freeze + human signoff UI, read-only 3-state PR reconciliation pills, live budget progress card, repo probe dialog, security posture & refusal audit views, verified in headless Chromium/Edge CDP E2E at `390px`/`400px`/`1320px`.

## v0.18.0-dsh.1 (SuperAgent `1.23.0-dsh.1` / Super Teams `0.15.0-dsh.1` / Shared Core `0.18.0` / Installer Skill `1.2.0`)

Implements all 8 v0.18 architecture rulings (`R1`–`R8`) across both DeepSeek Harness and Codex on a single SHA-256 locked shared `engine-core`:

- **R1 — Unified Product Entry & Locked Shared `engine-core` (`0.18.0`)**:
  - Extracted shared `goal-criteria`, `delivery-candidate`, `git-worktree`, `github-readonly`, and `delivery-service` into a locked shared core synchronized byte-for-byte with Codex (`core-lock.json` SHA-256 parity).
  - Enforced a single scheduler owner per `dataDir` inside DSH (`activeRuntimeOwners` registry) while preserving transparent backward compatibility for legacy entrypoints and existing `0.17.1` databases.
- **R2 — Frozen Goal Criteria & Unmapped User Requirement Visibility**:
  - Added `criteria_preview` / `criteria_freeze` / `criteria_get` / `criteria_signoff` actions; splits raw user goals into traceable segments and explicitly highlights any user requirement not covered by a mandatory check or named human sign-off (rejecting `skipped`, `neutral`, empty tests, or pending sign-offs).
- **R3 & R4 — Immutable Delivery Candidates, Bound Approvals & Crash-Safe Local Publish**:
  - Eliminated TOCTOU drift between preview and publish: approvals bind strictly to `(candidateId, commitOid, purpose, targetRef, criteriaRevision, gateHash)` — approving Candidate A can never publish A+B or survive revoked/drifted criteria.
  - Pinned frozen candidate commits under `refs/superagent/candidates/<candidateId>` to survive `git gc --prune=now` and engine restarts.
  - Added persistent `publish_intents` and `publish_reconcile` to distinguish crash-after-`git update-ref` (recovers matching receipt) from external branch occupation (`external_drift`, halts writes), while separating `local_branch_only` status from remote PR merge.
- **R5 & R6 — Immutable Accepted Snapshots, Incremental Integration Revisions & Base-Drift Reconciliation**:
  - Added `revisionOfCandidateId` + `affectedTaskIds` on `engine_submit` so integration revisions start cleanly from `C1.commitOid` without mutating accepted `A`/`B` records; `C2 = C1 + R1.patch` verifies tree OID equivalence against full replay from `baseCommit`, while replacing a snapshot (e.g., `A1 -> A2`) cleanly rebuilds from base so removed files disappear.
  - Added `candidate_base_drift` using isolated three-way `git merge-tree --write-tree` to report clean drift vs `integration_conflict` with exact `mergeBase`, `targetCommit`, `candidateCommit`, and `conflictPaths` without blindly re-dispatching tasks.
- **R7 & R8 — Three-Layer Status Separation & Read-Only GitHub PR Reconciliation**:
  - Added `pr_reconcile` (`writeRequestsMade: 0`) querying `state=all` across pages, preserving known PR IDs even when body markers are deleted, reporting `unknown` honestly when unbound closed PR ownership cannot be proven, and strictly separating remote merge status from local goal acceptance (`PR merged B` while locally verified `A` never auto-greens the goal).

## v0.17.1-dsh.1 (SuperAgent `1.22.1-dsh.1` / Super Teams `0.14.1-dsh.1` / Installer Skill `1.1.1`)

- **Strict Multi-Chat Workbench Session Isolation (Fixes Dual-Panel Cross-Talk)**:
  - Fixed all four cross-chat leakage points when chat A already has a mounted right-sidebar workbench and chat B requests opening its own team:
    1. `dsh-http.mjs` now tracks per-client `sessionId` on `/api/stream?sessionId=` and filters both SSE push and `/api/changes?since=&sessionId=` so `open-workbench` events for chat B are never delivered to chat A's subscribed workbench.
    2. `client.js` replaced the single global `window.__DSH_SUPERAGENT_LAST_TEAM__` slot with a per-session map (`lastTeamBySession`) and enforces exact `sessionId` matching inside `WorkbenchHost`'s `FOCUS_TEAM_EVENT` listener.
    3. `client.js` `openInRightSidebar(sessionId)` now prioritizes the explicit `sessionId` over `commandTarget(document.activeElement)` so opening chat B's tab never hijacks chat A's focused dock.
    4. `public/app.js` enforces strict `sessionId` matching inside `handleLiveEvent('open-workbench')`, passes `sessionId` on SSE/changes requests and manual `POST /api/teams`, and reconnects streams when `setSessionId` updates.
- **Right-Sidebar Git Worktree Team Creation & Merge Controls**:
  - Added `workspaceMode` (`isolated` | `git-worktree`) and conditional `repoPath` input (auto-prefilled from the active session's `cwd` when available) directly to the standard **New Team** modal in both DSH (`template.html`/`index.html`/`app.js`) and Codex (`index.html`/`app.js`).
  - Team overview now displays a `Git Worktree` badge, pinned `baseCommit`/`baseBranch`/`lastMerge` metadata, and interactive **Preview Git Merge** (`merge_preview`) & **Atomic Publish to New Branch** (`merge_apply`) controls.
- **Complete Companion Skill Sync & Explicit Full-Directory Backup Guidance**:
  - Synchronized all 4 DSH companion skills (`superagent-workflow` + all references, `workflow-quality`, `development-handoff`, `super-teams`) and READMEs with `v0.17.x` capabilities (`git-worktree`, `command_test`, `merge_preview`/`merge_apply`, `HANDOFF.md` + `changes.patch`).
  - Corrected misleading SQLite-only persistence wording across skills and docs to make clear that **copying only `engine.sqlite` does NOT preserve frozen deliverables or Git patches** — complete backups must copy the full `plugin-data/dsh-super-teams/` directory (`engine.sqlite` + `-wal`/`-shm`, `artifact-snapshots/`, `git-patches/`, `context/`, `attempts/`).

## v0.17.0-dsh.1 (SuperAgent `1.22.0-dsh.1` / Super Teams `0.14.0-dsh.1`)

- **Hardened `git-worktree` Collaboration Mode (`workspaceMode: "git-worktree"`)**:
  - Teams can now target a real local Git repository via `workspaceMode: "git-worktree"` + `repoPath`, pinning `baseCommit` at team creation while keeping every task attempt in an isolated detached Git worktree.
  - **Transitive Diamond-DAG Incremental Patch Replay**: Dependent tasks compute the transitive ancestor closure, deduplicate by `(taskId, snapshotId)`, sort topologically, and replay each accepted ancestor's verified incremental `changes.patch` cleanly (failing preflight with conflicting `taskId`/`snapshotId` references on patch conflict).
  - **Two-Tree Diff `writeScopes` Certification**: Candidates are sealed via an isolated temporary `GIT_INDEX_FILE` into an immutable `candidateCommit` and audited by `git diff --raw --find-renames -z <attemptStartCommit> <candidateCommit>` (catching detached-HEAD commits, rename old/new paths, deletions, mode `120000`/`160000`, symlinks, and Windows directory junctions).
  - **Isolated `.git`-Free Test & Freeze Execution**: Behavioral verification and snapshot freezing operate on a clean exported copy of `candidateCommit` with no `.git` metadata and full process-tree cleanup on timeout/exit.
  - **Safe `merge_preview` & Atomic Create-Only `merge_apply`**: Replays all accepted task patches in topological order inside a temporary detached staging worktree, runs optional behavioral `integrationCheck` on an exported `.git`-free tree, and atomically publishes `refs/heads/superagent/<slug>` via `git update-ref <ref> <oid> 0000...0000` without touching the user's active working tree or existing branches.
- **Polyglot Structured `command_test` Acceptance Gate**:
  - Added `command_test` as a polyglot behavioral check reaching `checked` state (requiring explicit `accept` / `accept_checked` review, while `autoAccept: true` remains strictly bound to immutable `ContextStore`-frozen `node_test` scripts to prevent transitive test-helper tampering), supporting structured local test runners (`node --test`, `pytest`, `python/python3 -m pytest|unittest`, `cargo test`, `go test`, `dotnet test`, `npm test` / `npm run test[:*]`).
  - Explicitly forbids `npx`, inline eval/preload flags (`-e`, `--eval`, `-p`, `-r`, `--require`, `python -c`, `go test -exec`, `cargo --config`, `npm --script-shell`), parent-directory traversal, host absolute paths, and zero-test false positives (`# tests 0` / `Ran 0 tests`).
- **Delivery Handoff Enhancement**:
  - `delivery.zip` exports now include SHA-256 verified `artifacts/<taskId>/changes.patch` and a sanitized `HANDOFF.md` integration checklist for `git-worktree` teams.

## v0.16.1-dsh.1 (SuperAgent `1.21.1-dsh.1` / Super Teams `0.13.1-dsh.1`)

- **Reconciliation & Lifecycle Hardening**:
  - Fixed post-restart and mid-flight turn identity reconciliation (`DshAdapter.inspect` + `Engine._inspectAttempt`) across both resident (`live.session`) and historical (`sessionQuery.observeSession`) sessions when `messageId !== childId`, preventing completed tasks from remaining stuck in `unknown` and holding concurrency/write-scope locks.
  - Fixed Cordis runtime async startup/disposal race (`DshSuperTeamsRuntime.ensureStarted` / `close`) so aborted initializations clean up immediately without leaking router timers, and transient startup failures reset `initPromise` for clean retry.
- **Verification & `writeScopes` Security Hardening**:
  - Enforced `write_scope_guard` workspace verification both **before** and **after** `node_test` execution so undeclared files generated during test runs cannot bypass `writeScopes` into `autoAccept`, while providing an isolated per-test `TMP`/`TEMP`/`TMPDIR` and sanitized minimal environment.
  - Extended runtime `write-scope-lock` mutex so unscoped tasks inside scope-managed teams serialize safely as `['*']` rather than bypassing active scoped teammates; raised workspace scan depth bound to 32 with explicit fail-closed checks and unconditional symlink rejection.
- **Workbench UI, HTTP Fence & Atomic Installer**:
  - Fixed cold-start `since=-1 -> 0` change-stream cursor initialization in `client.js` and `dsh-http.mjs` so the very first `open-workbench` signal is never dropped, with serialized abortable polling and session-scoped multi-window filtering.
  - Added cross-origin `Origin` host verification for state-mutating HTTP requests even inside fenced mode.
  - Hardened `scripts/install.mjs` with atomic temporary staging + rollback for packages and skills, collision-free profile-scoped backup directories, and single-pass environment-variable invocation for Windows `.cmd` wrappers.

## v0.16.0-dsh.1 (SuperAgent `1.21.0-dsh.1` / Super Teams `0.13.0-dsh.1`)

- **Universal DeepSeek Harness `0.2.x` Edition (Windows / macOS / Linux)**:
  - Broadened plugin compatibility range to `"dsh": ">=0.2.0-rc.1 <0.3.0-0"` and `"node": ">=22.13.0"`.
  - Added native plugin SVG icons (`assets/icon.svg`) and bilingual metadata (`locale/zh.json`, `locale/en.json`).
  - Registered native `ctx.skills` bundled skill providers (`rank: 600`) inside both plugins alongside self-contained `~/.dsh/skills` installation.
  - Added zero-dependency cross-platform installer, verifier, and uninstaller (`scripts/install.mjs`, `install.ps1`, `install.sh`) with automatic fallback to DeepSeek Harness's bundled runtime (`ELECTRON_RUN_AS_NODE=1`).
  - Added dedicated AI-agent installer skill (`skills/dsh-super-plugins-installer/SKILL.md`) and `AGENTS.md` so any AI coding agent can autonomously install and verify both plugins.
- **Architectural & Safety Hardening**:
  - Unified durable SQLite WAL store (`engine.sqlite`) surviving restarts; hid legacy `.super-teams` write tools behind `DSH_SUPER_TEAMS_LEGACY=1` (8 clean tools by default).
  - Enforced behavioral `node_test` gate (with inline `testScript` support) for `autoAccept: true`, blocking shallow `file_exists` / `file_contains` false positives.
  - Upgraded `writeScopes` with a runtime scheduler mutex (`write-scope-lock`) plus post-run out-of-scope file verification (`write_scope_guard`).
  - Upgraded Shadow DOM workbench mounting to Constructable `CSSStyleSheet` (`adoptedStyleSheets`) for strict CSP compatibility and zero horizontal overflow at `390px–400px` sidebar widths.
