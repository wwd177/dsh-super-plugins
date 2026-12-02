# Phase 3A Prefix Cache Paired Benchmark (`v0.23.0`)

- **Generated At**: `2026-12-02T15:58:06.027Z`
- **Host OS**: Windows (10.0.26200)
- **Locked Model / Effort**: `gpt-6.2-sol` / `effort=low` (fresh `ephemeral: true` turns)
- **Experimental Design**: **n = 10** interleaved pairs (AB/BA order), each running Worker 1 -> Worker 2 with an isolated per-(pair, arm) namespace prefix and ~10198B shared architectural ruling.
- **Pre-Registered Promotion Threshold**: Promote default `prefixCacheMode` from `legacy` to `stable-first` ONLY IF observed Worker-2 `cacheHitRate` improves by `>= +20.0pp` AND either latency OR conservative billable-input cost (50% discount on cached input) drops by `>= 5.0%`.

## Overall Comparison (`n = 10` Paired Fresh Threads)

| Mode | Static Shared Prefix Overlap | Worker-2 Succeeded | Worker-2 Total Input Tokens | Worker-2 Cached Input Tokens | Conservative Billable Input (50% cache disc.) | Mean Cache Hit Rate | Pooled Cache Hit Rate | Worker-2 Mean Latency |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `legacy` (default) | 170B (1.5%) | 10/10 | 348976 | 79104 | 309424 | 22.7% | 22.7% | 6358ms |
| `stable-first` | 11131B (97.7%) | 10/10 | 349209 | 76800 | 310809 | 22.0% | 22.0% | 7227ms |

- **Observed Lift (`stable-first` vs `legacy`)**: mean cache hit rate delta = `-0.7pp`, pooled delta = `-0.68pp`, Worker-2 latency reduction = `-13.67%`, conservative billable-input cost reduction = `-0.45%` (pair win/loss/tie on cacheHitRate: `4/5/1`).
- **Default Mode Decision**: **`legacy`** (Kept conservative default "legacy" because pre-registered promotion criteria (>=20pp lift AND >=5% latency or conservative cost reduction) were not satisfied).
- **DSH Headless Usage Probe**: `skipped` (exit=1, wallMs=3991, `usage.known=false`) — `{"type":"session","sessionId":"session-113818a8-d919-4cf0-8dae-d856b22092bf","cwd":"<local-path>"} {"type":"status","phase":"turn_start","turn":1} {"type":"status","phase":"step_start","turn":1,"step":1} {"type":"status","phase":"step_end","turn":1,"step":1} {"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"error","error":{"message":"llm-deepseek: no API key for provider route \"deeps`.

## Per-Pair Measurement Ledger

| Pair | Order | Legacy W2 (Overlap / Input / Cached / HitRate / Latency) | Stable-First W2 (Overlap / Input / Cached / HitRate / Latency) |
|---:|---|---|---|
| 1 | legacy -> stable-first | 170B / 34947 / 7552 / 21.6% / 5113ms | 11131B / 34914 / 0 / 0.0% / 5513ms |
| 2 | stable-first -> legacy | 170B / 34903 / 0 / 0.0% / 6226ms | 11131B / 34898 / 7552 / 21.6% / 5484ms |
| 3 | legacy -> stable-first | 170B / 34918 / 7552 / 21.6% / 5896ms | 11131B / 34956 / 7552 / 21.6% / 5820ms |
| 4 | stable-first -> legacy | 170B / 34929 / 0 / 0.0% / 5715ms | 11131B / 34880 / 16000 / 45.9% / 6299ms |
| 5 | legacy -> stable-first | 170B / 34880 / 16000 / 45.9% / 10378ms | 11131B / 34917 / 0 / 0.0% / 5982ms |
| 6 | stable-first -> legacy | 170B / 34836 / 16000 / 45.9% / 5282ms | 11131B / 34955 / 7552 / 21.6% / 6083ms |
| 7 | legacy -> stable-first | 170B / 34847 / 16000 / 45.9% / 5609ms | 11131B / 34899 / 0 / 0.0% / 19793ms |
| 8 | stable-first -> legacy | 170B / 34896 / 16000 / 45.9% / 5383ms | 11131B / 34979 / 30592 / 87.5% / 5860ms |
| 9 | legacy -> stable-first | 170B / 34923 / 0 / 0.0% / 6347ms | 11131B / 34888 / 7552 / 21.6% / 5709ms |
| 10 | stable-first -> legacy | 170B / 34897 / 0 / 0.0% / 7626ms | 11131B / 34923 / 0 / 0.0% / 5722ms |
