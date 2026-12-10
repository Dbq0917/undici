// 优化后的首页加载器：用 undici Pool 的连接预算解决“快查询被慢报表拖死”。
//
// 关键取舍（对应事故里互相咬着的四件事）：
// 1. connections=16 是上游连接硬上限：11 个首屏接口一次性各占一条独立通道，
//    慢报表只占自己那条，不再产生 HTTP/1.1 管道队头阻塞。
// 2. pipelining=1（默认值，这里显式写出）：一条连接同一时刻只跑一个请求，
//    杜绝“4 条通道 × 每条塞 10 个请求”时，排在 200ms 报表后面的快查询
//    必须等报表响应的问题。
// 3. 大图响应体只做流式排空、绝不落数组常驻；API JSON 体都很小，读完即释放。
// 4. 504/可重试传输错误在截止时间内固定退避重试（GET 幂等），单个故障不会
//    让整屏 Promise 干等；测量轮之前先 warmup，三次连开走热连接，时序确定。

'use strict'

const { Pool } = require('../../index.js')
const {
  HOMEPAGE_ENDPOINTS,
  IMAGE_COUNT
} = require('./endpoints')

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504])
const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT'
])

function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isRetryableError (error) {
  if (!error) return false
  if (RETRYABLE_ERROR_CODES.has(error.code)) return true
  return /other side closed|socket hang up|read ECONNRESET/i.test(error.message ?? '')
}

async function drainBody (body) {
  let bytes = 0
  if (!body) return bytes
  try {
    for await (const chunk of body) {
      bytes += chunk != null && typeof chunk.length === 'number' ? chunk.length : 0
      // 刻意不保存 chunk：大图块用完即弃，堆里不留下任何响应体引用。
    }
  } catch (error) {
    if (typeof body.destroy === 'function') {
      body.destroy(error)
    } else if (typeof body.cancel === 'function') {
      await body.cancel(error).catch(() => {})
    }
    throw error
  }
  return bytes
}

async function readJsonBody (body) {
  const chunks = []
  let bytes = 0
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    bytes += chunk.length
  }
  const raw = Buffer.concat(chunks, bytes).toString('utf8')
  return { data: JSON.parse(raw), bytes }
}

function createHomepageLoader (options = {}) {
  const origin = options.origin
  if (!origin) throw new Error('createHomepageLoader: origin is required')

  const maxConnections = options.maxConnections ?? 16
  const maxAttempts = options.maxAttempts ?? 3
  const retryBackoffMs = options.retryBackoffMs ?? 10
  const attemptTimeoutMs = options.attemptTimeoutMs ?? 1000
  const apiBudgetMs = options.apiBudgetMs ?? 700
  const imageConcurrency = options.imageConcurrency ?? 8

  const pool = new Pool(origin, {
    connections: maxConnections,
    pipelining: 1,
    headersTimeout: 5000,
    bodyTimeout: 5000,
    connectTimeout: 2000,
    keepAliveTimeout: 4000,
    keepAliveMaxTimeout: 8000
  })

  const counters = {
    requests: 0,
    retries: 0,
    retriedEndpoints: new Set(),
    imageBytes: 0,
    imagesDrained: 0
  }

  async function requestOnce (endpoint, attempt) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(new Error(`attempt timeout after ${attemptTimeoutMs}ms`)), attemptTimeoutMs)
    timeout.unref?.()
    const startedAt = performance.now()
    try {
      const response = await pool.request({
        method: 'GET',
        path: endpoint.path,
        headers: { accept: 'application/json', 'x-homepage-lane': 'critical' },
        signal: controller.signal
      })
      const { data, bytes } = await readJsonBody(response.body)
      return {
        ok: response.statusCode >= 200 && response.statusCode < 300,
        status: response.statusCode,
        data,
        bytes,
        ms: Number((performance.now() - startedAt).toFixed(2)),
        attempt
      }
    } finally {
      clearTimeout(timeout)
    }
  }

  async function fetchApi (endpoint) {
    const startedAt = performance.now()
    let lastError = null
    let lastStatus = null

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      counters.requests += 1
      if (attempt > 1 && performance.now() - startedAt >= apiBudgetMs) {
        lastError = new Error(`api budget ${apiBudgetMs}ms exhausted before attempt ${attempt}`)
        break
      }
      let result
      try {
        result = await requestOnce(endpoint, attempt)
      } catch (error) {
        lastError = error
        if (attempt >= maxAttempts || !isRetryableError(error)) break
        counters.retries += 1
        counters.retriedEndpoints.add(endpoint.name)
        await sleep(retryBackoffMs * attempt)
        continue
      }

      lastStatus = result.status
      if (result.ok) {
        return {
          name: endpoint.name,
          path: endpoint.path,
          group: endpoint.group,
          delayMs: endpoint.delayMs,
          status: result.status,
          attempts: attempt,
          bytes: result.bytes,
          ms: Number((performance.now() - startedAt).toFixed(2)),
          perAttemptMs: result.ms
        }
      }

      if (attempt >= maxAttempts || !RETRYABLE_STATUSES.has(result.status)) {
        break
      }
      counters.retries += 1
      counters.retriedEndpoints.add(endpoint.name)
      await sleep(retryBackoffMs * attempt)
    }

    return {
      name: endpoint.name,
      path: endpoint.path,
      group: endpoint.group,
      delayMs: endpoint.delayMs,
      status: lastStatus ?? 0,
      attempts: maxAttempts,
      ms: Number((performance.now() - startedAt).toFixed(2)),
      error: lastError ? (lastError.code ?? lastError.message) : `HTTP ${lastStatus}`
    }
  }

  async function drainImage (imageId) {
    const startedAt = performance.now()
    const response = await pool.request({
      method: 'GET',
      path: `/img/${imageId}`,
      headers: { accept: 'image/*' }
    })
    if (response.statusCode !== 200) {
      await drainBody(response.body)
      throw new Error(`image ${imageId} failed with status ${response.statusCode}`)
    }
    const bytes = await drainBody(response.body)
    counters.imagesDrained += 1
    counters.imageBytes += bytes
    return { imageId, bytes, ms: Number((performance.now() - startedAt).toFixed(2)) }
  }

  async function runImages () {
    let count = 0
    let bytesTotal = 0
    let nextId = 0
    const workers = Array.from({ length: imageConcurrency }, async () => {
      while (nextId < IMAGE_COUNT) {
        const imageId = nextId
        nextId += 1
        const drained = await drainImage(imageId)
        count += 1
        bytesTotal += drained.bytes
      }
    })
    await Promise.all(workers)
    return { count, bytes: bytesTotal }
  }

  // 一次完整首屏：11 个接口全部发起并等待齐全；大图流水线与之重叠，
  // 但不阻塞 firstScreen 计时。调用方必须检查 results 长度与 status。
  async function openHomepage ({ images = true } = {}) {
    const startedAt = performance.now()

    // 关键：先同步发起全部 11 个接口，使它们在同一个连接预算里先占通道。
    const apiPromises = HOMEPAGE_ENDPOINTS.map((endpoint) => fetchApi(endpoint))
    const imagesPromise = images ? runImages() : Promise.resolve(null)

    const results = await Promise.all(apiPromises)
    const firstScreenMs = Number((performance.now() - startedAt).toFixed(2))
    const imageSummary = await imagesPromise

    return {
      firstScreenMs,
      results,
      images: imageSummary
    }
  }

  // 预热：提前完成 DNS/connect/TLS 与 keep-alive 建链，让正式三次测量
  // 全部走热连接，消除“第一次握手”造成的首开抖动。
  async function warmup () {
    await openHomepage({ images: true })
  }

  async function close () {
    await pool.close()
  }

  return {
    pool,
    openHomepage,
    warmup,
    close,
    counters
  }
}

module.exports = {
  createHomepageLoader,
  drainBody,
  readJsonBody,
  isRetryableError
}
