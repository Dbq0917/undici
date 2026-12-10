# Fan-out a homepage without head-of-line blocking

<!--type=misc-->

A homepage often needs a dozen independent JSON interfaces at once: a slow
report (~200 ms), nine fast queries (~15 ms each), a flaky complaint queue,
and a batch of large images. The tempting knobs—opening dozens of channels or
packing many requests onto each channel—trade one constraint for another:

- More connections raise throughput but multiply resident response bodies and
  can trip upstream connection rate limits.
- Fewer connections with large `pipelining` factors reintroduce HTTP/1.1
  head-of-line blocking: responses on one socket are delivered in request
  order, so a 200 ms report pipelined ahead of 15 ms queries drags the fast
  queries to ~264 ms.
- A single `504` without a deadline or retry stalls the whole `Promise.all`
  screen.

The answer is a **bounded connection budget, no pipelining across mixed
latencies, streaming for large bodies, and bounded retry with a deadline**.
A complete deterministic reproduction with measured gates lives in the
`task/homepage-perf/` directory of this repository and its regression test is
`test/homepage-fanout.js`.

## Give the fan-out a fixed connection budget

Use one shared `Pool` per origin with `connections` set to the upstream
connection cap (for example `16`) and leave `pipelining` at its default of
`1`. Eleven first-screen requests then get eleven independent channels; the
slow report occupies only its own channel and cannot block the fast queries.

```js
import { Pool } from 'undici'

const origin = 'http://upstream.example'
const pool = new Pool(origin, {
  connections: 16,   // hard cap on upstream TCP connections
  pipelining: 1,     // one in-flight request per channel: no HoL blocking
  headersTimeout: 5_000,
  bodyTimeout: 5_000,
  keepAliveTimeout: 4_000,
  keepAliveMaxTimeout: 8_000
})
```

Dispatch all critical requests synchronously before starting background media
work. The pool assigns the first eleven dispatches to the first eleven
clients, so the critical lane never queues behind image traffic; media
requests only use the remaining capacity and the pool's FIFO queue.

```js
const ENDPOINTS = [
  { name: 'report', path: '/api/report' },   // ~200 ms
  { name: 'complaints', path: '/api/complaints' },
  { name: 'feed', path: '/api/feed' },
  // ...the other eight fast queries
]

async function readJson (response) {
  const chunks = []
  for await (const chunk of response.body) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

const started = performance.now()
const results = await Promise.all(ENDPOINTS.map(async (endpoint) => {
  const response = await pool.request({ method: 'GET', path: endpoint.path })
  if (response.statusCode !== 200) throw new Error(`${endpoint.name}: ${response.statusCode}`)
  return { name: endpoint.name, data: await readJson(response) }
}))
const firstScreenMs = performance.now() - started
```

With fixed 15 ms fast origins and a 200 ms report, the critical path is the
report (~200 ms plus overhead), not the sum of the endpoints. In the bundled
scenario the nine fast queries measure P50 ≈ 19 ms and every sample stays
below 25 ms after a warm-up, while a `connections: 4, pipelining: 10` lane
with the report first produces a fast-query P50 of ≈ 297 ms.

## Never retain large response bodies

Buffering forty multi-megabyte images as strings or `ArrayBuffer`s is what
grows the resident heap to ~92 MB and gets low-end devices killed. Consume
the body as a stream and keep only the bytes you actually need:

```js
async function drainImage (path) {
  const response = await pool.request({ method: 'GET', path })
  if (response.statusCode !== 200) {
    for await (const _ of response.body) { /* drain for reuse */ }
    throw new Error(`image ${path}: ${response.statusCode}`)
  }
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.length
    // Pipe to disk / an image decoder / a resize pipeline here.
    // Do not push `chunk` into a long-lived array.
  }
  return bytes
}
```

Run media through a small worker limiter (for example eight workers) on the
same bounded pool rather than `Promise.all` over every image. In the scenario
this keeps `heapUsed + external` after GC at ≈ 13 MiB for the whole
homepage while the naive buffered variant retains exactly 92,000,000 bytes.
If the UI needs thumbnails, request resized variants or stream the bytes to a
file/cache instead of holding full-size bodies.

## Retry `504` and transport races inside a deadline

A `504` is a response, not a reason to abandon the screen. For idempotent
GETs, retry retryable statuses (`429`, `500`, `502`, `503`, `504`) and
socket errors on a fresh channel, with a small bounded budget so a retry
cannot blow the first-screen SLA:

```js
import { RetryAgent } from 'undici'

const retryPool = new RetryAgent(pool, {
  maxRetries: 2,
  minTimeout: 10,   // tight fixed-ish backoff for the critical path
  maxTimeout: 100,
  retryAfter: true
})
```

`RetryAgent` only replays a request whose body is still replayable; GET requests
with no body are always safe. For the first-screen path, prefer a short
backoff and at most two retries (the scenario's one-shot `504` recovers on
the second attempt and the batch still completes at the 200 ms report
boundary). Background traffic can afford the default exponential backoff with
jitter. Pair retries with explicit timeouts (`headersTimeout`,
`bodyTimeout`, or an `AbortSignal`) so a hung channel cannot stall the batch
indefinitely.

If every interface is genuinely required, use `Promise.all` over the
retrying calls and fail the screen loudly only after the retry budget is
exhausted; do not use `Promise.allSettled` to silently drop a required
interface.

## Make repeated opens deterministic

"Three opens must look identical" is mostly a connection-warmth and
scheduling problem:

- **Warm the pool before measuring or before the first paint-critical open.**
  One preflight request (or a full warm-up open) establishes TCP and TLS
  channels and populates keep-alive sockets.
- Keep `keepAliveTimeout` / `keepAliveMaxTimeout` shorter than the shortest
  idle timeout of any proxy or load balancer on the path so the client
  retires idle channels itself before an intermediary tears them down.
- Use fixed origin delays and avoid `Math.random()` in the measured critical
  path; confine random jitter to retry/backoff.
- Reuse one dispatcher for the whole app instead of creating a fresh `Pool`
  per open, which would discard warm channels and re-open sockets.

In the bundled harness, three measured opens after one warm-up land at
`201.7 / 201.6 / 201.8 ms` (spread `0.2 ms`) against an 800 ms budget.

## Checklist

| Symptom | Setting / pattern |
| --- | --- |
| Fast queries delayed by a slow report on the same channel | `pipelining: 1`; give each concurrent request its own connection via `connections` ≥ fan-out size |
| Too many upstream connections / rate limiting | One shared `Pool` with `connections: 16` (or your upstream cap) |
| Large images balloon the heap | Stream and discard/pipe bodies; bounded media concurrency; never retain full bodies |
| One `504` or socket reset stalls the screen | `RetryAgent` / bounded retry on idempotent GETs plus explicit timeouts |
| First open slow, later opens fast and noisy | Warm-up, shared long-lived pool, sensible `keepAliveTimeout` |
| Run-to-run timing differs | Deterministic server delays, warm keep-alive channels, no randomness in the critical path |

## Verify the numbers

```sh
node task/homepage-perf/verify.js            # full before/after gates, exit code
node --expose-gc --test test/homepage-fanout.js
npm run homepage:perf
npm run test:homepage
```

The verifier starts a deterministic mock upstream (11 endpoints + 40 images +
an injectable one-shot `504`), runs the naive baselines and the optimized
loader in isolated child processes, and asserts: all 11 interfaces complete
within 800 ms on three consecutive opens; fast-query P50 ≤ 30 ms and every
fast sample ≤ 100 ms; three-open spread ≤ 60 ms; resident `heapUsed +
external` after GC ≤ 40 MiB; peak business connections ≤ 16; and the injected
`504` is recovered without losing an interface.
