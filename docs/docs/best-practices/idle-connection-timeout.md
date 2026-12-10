# Idle Connection Timeouts

<!--type=misc-->

Undici keeps HTTP/1.1 connections alive in a pool so that sequential requests
pay the TCP (and, for HTTPS, TLS) handshake only once. This is what keeps
tail latency low. A reverse proxy or load balancer sitting in front of the
origin, however, almost always applies its own *idle timeout*: a channel with
no bytes in flight for longer than that timeout is closed, often without
notifying the client first.

If the proxy's idle timeout is shorter than Undici's `keepAliveTimeout`, the
client can hand the next request to a socket that the proxy has already torn
down. The write is lost on a dead channel and the request fails with
`UND_ERR_SOCKET` / `other side closed`, even though the client's own counters
still considered the connection healthy.

This page describes a defence in depth. No single layer is sufficient on its
own, because a TCP `FIN` or `RST` that arrives in the same event-loop turn as
the write cannot be observed before the bytes are sent.

## 1. Retire idle sockets before the proxy does

Make Undici's idle timeout strictly shorter than the shortest idle timeout of
any intermediary on the path. The client then closes the channel itself while
it is still healthy and opens a fresh one for the next request, so the write
never lands on a proxy-killed socket.

For a proxy that reaps channels after 120&nbsp;ms of idleness:

```js
import { Client } from 'undici'

const client = new Client('https://payment.example.com', {
  keepAliveTimeout: 100, // below the 120ms proxy idle cutoff
  keepAliveMaxTimeout: 100
})
```

`keepAliveMaxTimeout` is set as well because a server `Keep-Alive` header can
otherwise raise the effective timeout back above the proxy's cutoff. Leave a
small safety margin for timer and scheduling jitter rather than matching the
proxy value exactly.

This preserves connection pooling for the burst of traffic that actually
overlaps, so the cost of a new handshake is paid only after a genuinely idle
period. It avoids the large, permanent latency increase of disabling reuse
entirely (for example setting the timeout to ~1&nbsp;ms), which forces a
handshake on every request.

## 2. Retry the residual transport race

A proxy can still close a channel in the same event-loop turn that a request
is dispatched, before the client processes the `FIN`/`RST`. Wrap the
dispatcher in a `RetryAgent` so that a retryable transport error
(`ECONNRESET`, `EPIPE`, `UND_ERR_SOCKET`, …) is transparently re-dispatched on
a fresh connection:

```js
import { Client, RetryAgent } from 'undici'

const base = new Client('https://payment.example.com', {
  keepAliveTimeout: 100,
  keepAliveMaxTimeout: 100
})

const client = new RetryAgent(base, {
  methods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE', 'POST'],
  minTimeout: 10,
  maxRetries: 3
})
```

`RetryHandler` only replays a request while its body is still replayable.
Once a streaming or one-shot body has been consumed, the error is surfaced to
the caller instead of being retried, because Undici cannot send that body
again. Use a `string`, `Buffer`, `Blob`, or `FormData` body (or buffer the
payload yourself) when a request must remain retryable.

## 3. Make the server side idempotent

A transport error is ambiguous: the origin may have processed the request
just before the channel died. A retry can therefore arrive *after* the first
attempt already mutated state. For non-idempotent operations such as refunds
or payouts, retries are only safe when the server deduplicates them.

Attach a stable idempotency key to every logical request and have the server
ignore a repeated key instead of inserting a second row:

```js
const res = await client.request({
  method: 'POST',
  path: '/refund',
  headers: { 'idempotency-key': refund.id },
  body: JSON.stringify(refund)
})
```

The key must be generated once per logical operation and reused for every
attempt and every whole-batch replay, not regenerated on each try. With the
key enforced at the database (for example a unique constraint on the refund
id), running the same batch twice produces the same number of rows, even when
individual requests are retried underneath.

## Summary

| Layer | Mechanism | What it guarantees |
| --- | --- | --- |
| Client timers | `keepAliveTimeout` / `keepAliveMaxTimeout` below the proxy cutoff | Idle sockets are retired while healthy; writes avoid known-dead channels without giving up pooling |
| Transport retry | `RetryAgent` with retryable error codes | The same-turn close race is retried on a fresh connection, provided the body is replayable |
| Server dedupe | Idempotency key + unique constraint | Retries and batch replays never double-write, so repeated runs match row-for-row |
