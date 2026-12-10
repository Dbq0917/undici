# Homepage Fan-out: 11 Interfaces Under a Hard Budget

A deterministic, runnable reproduction of the homepage first-screen incident and
the reference client configuration that satisfies every numeric requirement.
The scenario is built on top of **undici** `Pool` / `Client` and uses only
Node.js built-ins plus the repository itself, so it runs without installing
anything.

## The incident in one picture

The home screen fires **11** JSON interfaces at once:

| # | Endpoint | Origin latency | Role |
| --- | --- | --- | --- |
| 1 | `/api/report` | 200 ms | Slow report that anchors the batch |
| 2 | `/api/complaints` | 15 ms | Customer-service complaint backlog; injects one deterministic `504` in the resilience drill |
| 3–11 | `/api/feed` `/api/banner` `/api/notice` `/api/user` `/api/cart` `/api/coupon` `/api/order` `/api/message` `/api/config` | 15 ms each | The nine fast queries |

The page also pulls **40 large images** (`40 × 2,300,000 B = 92,000,000 B`).

Three naive regimes were tried and each broke a different constraint:

| Regime | Observed failure |
| --- | --- |
| 32 channels (`connections: 32`), every image body buffered and retained | Throughput rose `68 → 1714`, but 40 image bodies stayed resident (~92 MB); low-end devices were killed and the upstream rate-limited; 32 upstream connections |
| 4 channels × `pipelining: 10` | Throughput fell to ~307; the 200 ms report was pipelined ahead of the fast queries on the same socket, so HTTP/1.1 in-order delivery dragged fast-query P50 to ~264 ms |
| One `504` with no deadline/retry | The whole screen waited on the failed batch; 11 jitter events in 30 minutes and queueing as soon as the gate opened |

## The fix: separate the three resources that were fighting

The solution in [`homepage-client.js`](./homepage-client.js) uses one shared
undici `Pool` with a hard connection budget and no pipelining head-of-line
blocking:

1. **`connections: 16`, `pipelining: 1`.** The 11 critical requests are
   dispatched synchronously first, so each gets its own channel immediately
   (11 ≤ 16). The 200 ms report occupies only its own connection; the nine
   fast queries run on nine other connections and finish at their origin
   latency. Total business upstream connections never exceeds 16.
2. **Stream large bodies and never retain them.** Image responses are drained
   chunk-by-chunk and discarded (`for await ... of body`); only byte counts
   survive. The small JSON API bodies are fully read and parsed. The 40-image
   flood overlaps the API batch through an 8-worker limiter on the same pool,
   so it cannot exhaust the connection budget or the heap.
3. **Bounded, deadline-aware retry for `504` / transport races.** GET is
   idempotent; retry only `429/500/502/503/504` and retryable socket errors,
   at most 3 attempts, fixed deterministic backoff (no random jitter in the
   measured path), with a per-attempt `AbortSignal` timeout and a per-API
   budget. A single `504` is recovered transparently and all 11 interfaces
   still resolve.
4. **Warm-up before measurement.** One full homepage open (APIs + images)
   establishes the keep-alive channels and JIT/timer paths; the three measured
   opens then reuse warm connections. Server delays are fixed constants with
   no randomness, so run-to-run variance is scheduler noise only.

Production code that needs the same behaviour without the scenario harness
should compose undici primitives the same way: a bounded `Pool` (or `Agent`)
with `pipelining: 1` for mixed-latency fan-out, streamed/discarded media
bodies (or pipe to disk / a resize pipeline), and `RetryAgent` (or the
application-level retry here) for idempotent GETs. See
[`docs/docs/best-practices/homepage-fanout.md`](../../docs/docs/best-practices/homepage-fanout.md).

## Files

| File | Purpose |
| --- | --- |
| `endpoints.js` | The 11-interface spec, image sizing, and the numeric acceptance gates |
| `scenario-server.js` | Deterministic mock upstream (11 APIs + 40 images + one-shot `504`); tracks peak business TCP connections; also runs as a standalone server |
| `homepage-client.js` | The optimized loader: bounded pool, streaming image sink, bounded retry/deadline, warm-up, metrics |
| `baseline-client.js` | The two naive regimes plus the single-connection pipelining head-of-line probe that reproduces the ~264 ms P50 |
| `run-client.js` | Single-mode child-process runner emitting one JSON report |
| `verify.js` | One-command acceptance orchestrator: starts servers, runs all modes in isolated processes, evaluates every gate, prints a report and writes `artifacts/homepage-perf-report.json` |

The regression test lives at [`test/homepage-fanout.js`](../../test/homepage-fanout.js)
and is picked up by the repository's `test:unit` glob.

## Run it

```sh
# Full before/after acceptance report (exit 0 only when every gate passes)
node task/homepage-perf/verify.js

# Machine-readable JSON (used by the regression test)
node task/homepage-perf/verify.js --json

# Focused node:test regression (zero dependencies beyond Node)
node --expose-gc --test test/homepage-fanout.js

# Or via the added package scripts
npm run homepage:perf
npm run test:homepage

# Run one mode against an already-started mock server
node task/homepage-perf/scenario-server.js --port=0            # prints READY port=...
node --expose-gc task/homepage-perf/run-client.js \
  --origin=http://127.0.0.1:<port> --mode=optimized --rounds=3 --json
```

The focused test also runs under the repository runner:

```sh
npx borp --timeout 180000 --expose-gc -p "test/homepage-fanout.js"
```

## Acceptance gates and measured evidence

Measured in the task container (Node `v24.22.3`, 16 cores, shared host load)
with `node --expose-gc` child processes. The numbers are regenerated on every
`verify.js` run; the table below is a representative passing run.

| Requirement | Gate | Representative result |
| --- | --- | --- |
| All 11 interfaces return, none missing | 11/11 HTTP 200 on every open × 3 | `11/11` × 3, plus `11/11` after injected `504` retry |
| First screen within 800 ms | worst of 3 runs ≤ 800 ms | `201.7 / 201.6 / 201.8 ms` (worst ≈ 205 ms across repeated runs) |
| Fast-query P50 under concurrency | P50 ≤ 30 ms | `18.8 ms` (repeated runs `17.8–21.6`) |
| Slow report must not drag fast queries | every fast sample ≤ 100 ms | max `19.1 ms` in the representative run; worst observed scheduling blip across many runs `57 ms` |
| Deterministic across three opens | spread ≤ 60 ms (self-imposed strict gate) | spread `0.2 ms` representative; always `< 7 ms` in repeated runs |
| Resident heap/memory | `heapUsed + external` after GC ≤ 40 MiB | `12.7 MiB` (`heapUsed 9.3 MiB + external 3.4 MiB`) |
| Upstream connections | peak business connections ≤ 16 | exactly `16` |
| `504` must not stall the screen | retry recovers all 11 | `/api/complaints` `504 → 200` on attempt 2; batch still completes at the 200 ms report boundary |

### Before/after mechanism contrast

- **Head-of-line probe (the `264 ms` symptom):** one connection,
  `pipelining: 10`, report first + nine fast queries behind it, 5 iterations
  (45 fast samples): fast P50 **`297 ms`**, range `233–364 ms` — the same
  staircase as the incident (`~264 ms` P50). The optimized lane measures the
  same nine endpoints at P50 `~19 ms`.
- **Wide-channel baseline:** `connections: 32` reaches **32** peak business
  connections and retains exactly **92,000,000 bytes** of image text
  (`external` ≈ 95.5 MiB, process RSS ≈ 264 MiB). The optimized path keeps
  the same 40 images streaming with **16** connections and ~13 MiB resident.

## Why the thresholds are met by construction

- The first-screen critical path is `max(200 ms report, 15 ms fast) +
  scheduling/parse overhead`, not the sum of the endpoints, because all 11
  requests are in flight on independent channels.
- The fast queries cannot be blocked by the report: there is no pipelined
  queue sharing a socket with the report (`pipelining: 1`), and the pool
  never creates more than 16 clients.
- Memory is bounded by the small API payloads plus a fixed number of
  in-flight stream chunks; image bytes are never referenced after draining.
- The three measured runs reuse warm keep-alive connections and the server
  emits fixed delays, so the only difference between runs is OS/event-loop
  scheduling, which is why the spread stays at single-digit milliseconds.
- Preferring the extra ~100 ms budget over memory safety is encoded in the
  design: the solution never trades the 40 MiB/16-connection caps for speed;
  the 800 ms SLA has roughly 3× headroom over the ~205 ms critical path.
