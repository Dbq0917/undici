// 事故现状的两种朴素写法，仅用于对照复现，不参与验收门。
//
// baseline-hol:  4 条通道、每条 pipelining=10。11 个请求按发起顺序
//                把 10 个请求压进同一条连接，200ms 报表排在队首，
//                同连接上的快查询必须按 HTTP/1.1 响应顺序等完报表。
// baseline-wide: 32 条通道（把通道开到 32），40 张大图响应体全部
//                读成字符串并常驻在数组里，模拟 92MB 堆占用与 32 上游连接。

'use strict'

const { Pool, Client } = require('../../index.js')
const {
  HOMEPAGE_ENDPOINTS,
  IMAGE_COUNT,
  IMAGE_BYTES
} = require('./endpoints')

async function readAllText (body) {
  const chunks = []
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  // latin1 一字符一字节，等价于 App 把二进制大图当文本/Base64 前的常驻串，
  // 这样 40 张 2.3MB 图会实打实占用 V8 堆约 92MB。
  return Buffer.concat(chunks).toString('latin1')
}

async function runBaselineHol (origin, { rounds = 3 } = {}) {
  const pool = new Pool(origin, {
    connections: 4,
    pipelining: 10,
    headersTimeout: 10000,
    bodyTimeout: 10000
  })
  const roundsReport = []
  const records = []

  try {
    for (let round = 0; round < rounds; round += 1) {
      const startedAt = performance.now()
      const settled = await Promise.all(HOMEPAGE_ENDPOINTS.map(async (endpoint) => {
        const endpointStarted = performance.now()
        const response = await pool.request({
          method: 'GET',
          path: endpoint.path,
          headers: { accept: 'application/json' }
        })
        // 朴素写法：读完整个 JSON 体才算回来，且不做任何重试/超时治理。
        const text = await readAllText(response.body)
        JSON.parse(text)
        const ms = Number((performance.now() - endpointStarted).toFixed(2))
        records.push({ name: endpoint.name, group: endpoint.group, ms })
        return { name: endpoint.name, group: endpoint.group, status: response.statusCode, ms }
      }))
      roundsReport.push({
        round: round + 1,
        firstScreenMs: Number((performance.now() - startedAt).toFixed(2)),
        endpoints: settled
      })
    }
  } finally {
    await pool.close()
  }

  const holProbe = await runHolHeadOfLineProbe(origin, { iterations: 5 })

  return { mode: 'baseline-hol', rounds: roundsReport, records, holProbe }
}

// 最极端也最确定性的事故形态：一条 HTTP/1.1 通道上按顺序塞 10 个请求，
// 200ms 报表排在队首，九个 15ms 快查询排在其后。HTTP/1.1 响应必须按请求
// 顺序交付，于是快查询的等待时间随管道位置阶梯式上升，P50 落在 ~260ms。
async function runHolHeadOfLineProbe (origin, { iterations = 5 } = {}) {
  const client = new Client(origin, {
    connections: 1,
    pipelining: 10,
    headersTimeout: 10000,
    bodyTimeout: 10000
  })
  const fastSamples = []
  const iterationReports = []

  try {
    const warm = await client.request({ method: 'GET', path: '/api/config' })
    await readAllText(warm.body)

    const lane = HOMEPAGE_ENDPOINTS.map((endpoint) => ({
      name: endpoint.name,
      group: endpoint.group,
      path: endpoint.path
    }))

    for (let iteration = 0; iteration < iterations; iteration += 1) {
      const batchStartedAt = performance.now()
      const settled = await Promise.all(lane.map(async (endpoint) => {
        const startedAt = performance.now()
        const response = await client.request({ method: 'GET', path: endpoint.path })
        await readAllText(response.body)
        const ms = Number((performance.now() - startedAt).toFixed(2))
        if (endpoint.group === 'fast') fastSamples.push(ms)
        return { name: endpoint.name, group: endpoint.group, ms }
      }))
      iterationReports.push({
        iteration: iteration + 1,
        batchMs: Number((performance.now() - batchStartedAt).toFixed(2)),
        latencies: settled
      })
    }
  } finally {
    await client.close()
  }

  const sorted = [...fastSamples].sort((a, b) => a - b)
  const p50 = sorted[Math.floor(sorted.length / 2)]
  return {
    iterations,
    fastSampleCount: fastSamples.length,
    fastP50Ms: Number(p50.toFixed(2)),
    fastMaxMs: Number(Math.max(...fastSamples).toFixed(2)),
    fastMinMs: Number(Math.min(...fastSamples).toFixed(2)),
    iterationsReport: iterationReports
  }
}

async function runBaselineWide (origin, { imageCount = IMAGE_COUNT } = {}) {
  const pool = new Pool(origin, {
    connections: 32,
    pipelining: 1,
    headersTimeout: 10000,
    bodyTimeout: 10000
  })
  const retainedBodies = []
  const endpointRecords = []

  try {
    const startedAt = performance.now()
    const apiResults = await Promise.all(HOMEPAGE_ENDPOINTS.map(async (endpoint) => {
      const t0 = performance.now()
      const response = await pool.request({ method: 'GET', path: endpoint.path })
      await readAllText(response.body)
      const ms = Number((performance.now() - t0).toFixed(2))
      endpointRecords.push({ name: endpoint.name, group: endpoint.group, ms })
      return { name: endpoint.name, status: response.statusCode, ms }
    }))

    // 四十张大图全部并发拉取，响应体字符串长期保留在数组中（事故写法）。
    const images = await Promise.all(Array.from({ length: imageCount }, async (_, imageId) => {
      const response = await pool.request({ method: 'GET', path: `/img/${imageId}` })
      const text = await readAllText(response.body)
      retainedBodies.push(text)
      return { imageId, chars: text.length }
    }))

    const elapsedMs = Number((performance.now() - startedAt).toFixed(2))

    // 强制 GC 后再量，确保 92MB 是“常驻”而非待回收垃圾。
    if (typeof global.gc === 'function') {
      global.gc()
      global.gc()
    }
    const memory = process.memoryUsage()

    return {
      mode: 'baseline-wide',
      elapsedMs,
      apiResults,
      imageCount: images.length,
      retainedBytes: retainedBodies.reduce((total, body) => total + body.length, 0),
      memory: {
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        externalBytes: memory.external,
        rssBytes: memory.rss
      },
      // 持有引用，防止上面的数组在返回前被优化掉；同时把总量挂到报告上。
      retainedKeepAlive: retainedBodies.length * IMAGE_BYTES
    }
  } finally {
    // 报告生成后再释放池；retainedBodies 随进程退出回收。
    await pool.close()
  }
}

module.exports = { runBaselineHol, runBaselineWide, runHolHeadOfLineProbe }
