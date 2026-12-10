'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createServer } = require('node:http')
const { once } = require('node:events')
const { Client, RetryAgent } = require('..')

// Reproduces the "other side closed" payout-callback incident: an entry
// reverse proxy considers a keep-alive channel idle and tears it down while
// the client still believes the socket is alive. The next request is then
// written onto a channel that is already gone.
//
// Two guarantees are asserted:
//   1. A request is never handed to the application as a failure that was
//      written onto a dead channel (the client either proactively retires the
//      idle socket or transparently retries on a fresh one).
//   2. Replaying the whole batch lands the same number of rows, provided the
//      server deduplicates on a stable request key.

const PROXY_IDLE_TIMEOUT_MS = 120

async function startOrigin (t, { onRequest }) {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      onRequest(req, body)
      res.end('ok')
    })
  })

  // Track every TCP channel the proxy opens and kill it once it has been idle
  // for longer than the proxy's idle timeout. `resetAndDestroy` models an RST;
  // a graceful FIN (`socket.end`) is covered by the keep-alive timer tests.
  const channels = new Set()
  server.on('connection', (socket) => {
    channels.add(socket)
    socket.on('close', () => channels.delete(socket))
    let timer = setTimeout(kill, PROXY_IDLE_TIMEOUT_MS)
    const arm = () => {
      clearTimeout(timer)
      timer = setTimeout(kill, PROXY_IDLE_TIMEOUT_MS)
    }
    function kill () {
      clearTimeout(timer)
      if (!socket.destroyed) {
        socket.resetAndDestroy()
      }
    }
    socket.on('data', arm)
  })

  server.listen(0)
  await once(server, 'listening')
  t.after(() => server.close())

  return { server, channels }
}

test('proactively retires idle sockets before the proxy idle cutoff', async (t) => {
  // keepAliveTimeout below the proxy's 120ms cutoff so the client itself closes
  // idle channels first; no request is ever written onto a proxy-killed socket.
  const seenBodies = []
  const { server } = await startOrigin(t, {
    onRequest (req, body) { seenBodies.push(body) }
  })

  const client = new Client(`http://localhost:${server.address().port}`, {
    keepAliveTimeout: 100,
    keepAliveMaxTimeout: 100
  })
  t.after(() => client.close())

  const disconnects = []
  client.on('disconnect', (origin, targets, err) => {
    if (err?.message !== 'The client is destroyed') {
      disconnects.push(err)
    }
  })

  const failures = []
  for (let i = 0; i < 20; i++) {
    // Leave the channel idle longer than the proxy's 120ms cutoff on purpose.
    await new Promise((resolve) => setTimeout(resolve, 200))
    try {
      const res = await client.request({
        path: '/pay',
        method: 'POST',
        body: `refund-${i}`
      })
      await res.body.dump()
    } catch (err) {
      failures.push(err)
    }
  }

  assert.equal(failures.length, 0, 'no request may fail on a dead channel')
  assert.equal(seenBodies.length, 20)
  assert.deepEqual(seenBodies, Array.from({ length: 20 }, (_, i) => `refund-${i}`))
  // The client's own keep-alive timer, not a proxy RST, tears idle sockets down.
  for (const err of disconnects) {
    assert.equal(err.code, 'UND_ERR_INFO')
    assert.equal(err.message, 'socket idle timeout')
  }
})

test('transparently retries the same-turn race on a fresh connection', async (t) => {
  // Even with a long keepAliveTimeout (the client cannot always know the
  // proxy's cutoff), an RST that lands in the same event-loop turn as the
  // write must surface as a retry on a new connection rather than a failed
  // request.
  const arrivals = []
  const { server, channels } = await startOrigin(t, {
    onRequest (req, body) { arrivals.push(body) }
  })

  const base = new Client(`http://localhost:${server.address().port}`, {
    keepAliveTimeout: 600e3
  })
  const client = new RetryAgent(base, {
    methods: ['GET', 'POST'],
    minTimeout: 5,
    maxRetries: 3
  })
  t.after(() => client.close())
  base.on('disconnect', () => {})

  const failures = []
  for (let i = 0; i < 20; i++) {
    const warm = await client.request({ path: '/', method: 'GET' })
    await warm.body.dump()
    // Kill the idle channel in the same turn the next request is dispatched.
    setImmediate(() => {
      for (const socket of channels) {
        socket.resetAndDestroy()
      }
    })
    try {
      const res = await client.request({
        path: '/pay',
        method: 'POST',
        body: `refund-${i}`
      })
      await res.body.dump()
    } catch (err) {
      failures.push(err)
    }
  }

  assert.equal(failures.length, 0, 'the same-turn RST must be retried, not failed')
  // Every logical refund arrived at least once.
  for (let i = 0; i < 20; i++) {
    assert.ok(arrivals.includes(`refund-${i}`), `refund-${i} never arrived`)
  }
})

test('replaying a batch yields the same row count with idempotency keys', async (t) => {
  // Models the payment DB: inserts are deduplicated on the idempotency key
  // carried by every callback, so retries and whole-batch replays cannot
  // double-write a refund.
  const rows = new Map()
  const { server, channels: liveChannels } = await startOrigin(t, {
    onRequest (req, body) {
      if (req.method !== 'POST') {
        return
      }
      const key = req.headers['idempotency-key']
      assert.ok(key, 'a refund callback must carry an idempotency key')
      if (!rows.has(key)) {
        rows.set(key, body)
      }
    }
  })

  const base = new Client(`http://localhost:${server.address().port}`, {
    keepAliveTimeout: 600e3
  })
  const client = new RetryAgent(base, {
    methods: ['GET', 'POST'],
    minTimeout: 5,
    maxRetries: 3
  })
  t.after(() => client.close())
  base.on('disconnect', () => {})

  const batch = Array.from({ length: 20 }, (_, i) => ({
    key: `refund-key-${i}`,
    body: `refund-${i}`
  }))

  async function runBatch (channels) {
    for (const item of batch) {
      const warm = await client.request({ path: '/', method: 'GET' })
      await warm.body.dump()
      setImmediate(() => {
        for (const socket of channels) {
          socket.resetAndDestroy()
        }
      })
      const res = await client.request({
        path: '/pay',
        method: 'POST',
        headers: { 'idempotency-key': item.key },
        body: item.body
      })
      await res.body.dump()
    }
  }

  await runBatch(liveChannels)
  assert.equal(rows.size, 20, 'first batch inserts 20 rows')

  // Run the exact same batch a second time.
  await runBatch(liveChannels)
  assert.equal(rows.size, 20, 'replaying the batch must not add any row')

  assert.deepEqual(
    [...rows.keys()].sort(),
    batch.map((item) => item.key).sort()
  )
})
