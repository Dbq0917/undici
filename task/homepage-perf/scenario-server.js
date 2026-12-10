// 确定性模拟上游：11 个首页接口 + 40 张大图 + 可注入的一次性 504。
// 同时统计服务端观测到的峰值并发 TCP 连接数（上游连接数口径）。

'use strict'

const http = require('node:http')
const {
  ENDPOINTS_BY_PATH,
  FAULT_504_DELAY_MS,
  IMAGE_COUNT,
  IMAGE_BYTES
} = require('./endpoints')

function buildReportPayload () {
  const rows = []
  for (let i = 0; i < 240; i++) {
    rows.push({
      id: `R${String(i).padStart(5, '0')}`,
      channel: ['app', 'web', 'mini'][i % 3],
      complaints: (i * 37) % 97,
      amount: ((i * 1009) % 500000) / 100
    })
  }
  return {
    generatedBy: 'scenario-report',
    window: 'last-30-min',
    jitterEvents: 11,
    rows
  }
}

function buildFastPayload (name) {
  return {
    endpoint: name,
    items: Array.from({ length: 24 }, (_, index) => ({
      id: `${name}-${index}`,
      title: `${name} item ${index}`,
      rank: index
    }))
  }
}

function createScenarioServer (options = {}) {
  const faultComplaintsOnce = options.faultComplaintsOnce === true
  const imageBytes = options.imageBytes ?? IMAGE_BYTES
  // 所有大图共享同一块确定性字节，服务端不为每个响应复制 body。
  const imageBody = Buffer.alloc(imageBytes, 0x4a)
  const reportPayload = JSON.stringify(buildReportPayload())

  const stats = {
    peakConnections: 0,
    activeConnections: 0,
    peakBusinessConnections: 0,
    businessActiveConnections: 0,
    totalRequests: 0,
    imageRequests: 0,
    imageBytesServed: 0,
    fault504Served: 0,
    statusCounts: new Map(),
    pathCounts: new Map()
  }

  let complaintsFaultRemaining = faultComplaintsOnce ? 1 : 0
  const sockets = new Set()

  function refreshBusinessPeak () {
    let businessActive = 0
    for (const socket of sockets) {
      if (socket.__business === true && !socket.destroyed) businessActive += 1
    }
    stats.businessActiveConnections = businessActive
    if (businessActive > stats.peakBusinessConnections) {
      stats.peakBusinessConnections = businessActive
    }
  }

  function recordStatus (status) {
    stats.statusCounts.set(status, (stats.statusCounts.get(status) ?? 0) + 1)
  }

  const server = http.createServer((req, res) => {
    stats.totalRequests += 1
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    stats.pathCounts.set(pathname, (stats.pathCounts.get(pathname) ?? 0) + 1)

    if (pathname === '/__stats') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(statsSnapshot()))
      return
    }

    if (pathname === '/__reset') {
      stats.peakConnections = 0
      stats.peakBusinessConnections = 0
      stats.businessActiveConnections = 0
      stats.totalRequests = 0
      stats.imageRequests = 0
      stats.imageBytesServed = 0
      stats.fault504Served = 0
      stats.statusCounts.clear()
      stats.pathCounts.clear()
      complaintsFaultRemaining = faultComplaintsOnce ? 1 : 0
      res.writeHead(204)
      res.end()
      return
    }

    // 管理探针（/__stats、/__reset）走独立短连接，不计入“上游业务连接数”。
    req.socket.__business = true
    refreshBusinessPeak()

    const imageMatch = /^\/img\/(\d+)$/.exec(pathname)
    if (imageMatch) {
      const imageId = Number(imageMatch[1])
      if (!Number.isInteger(imageId) || imageId < 0 || imageId >= IMAGE_COUNT) {
        recordStatus(404)
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'image not found' }))
        return
      }
      stats.imageRequests += 1
      stats.imageBytesServed += imageBytes
      recordStatus(200)
      res.writeHead(200, {
        'content-type': 'image/jpeg',
        'content-length': String(imageBytes),
        'cache-control': 'no-store'
      })
      res.end(imageBody)
      return
    }

    const endpoint = ENDPOINTS_BY_PATH.get(pathname)
    if (!endpoint) {
      recordStatus(404)
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unknown endpoint', path: pathname }))
      return
    }

    if (endpoint.name === 'complaints' && complaintsFaultRemaining > 0) {
      complaintsFaultRemaining -= 1
      setTimeout(() => {
        stats.fault504Served += 1
        recordStatus(504)
        if (!res.destroyed) {
          res.writeHead(504, {
            'content-type': 'application/json',
            'retry-after': '0',
            connection: 'keep-alive'
          })
          res.end(JSON.stringify({ error: 'gateway_timeout', endpoint: endpoint.name }))
        }
      }, FAULT_504_DELAY_MS)
      return
    }

    const payload = endpoint.group === 'slow'
      ? reportPayload
      : JSON.stringify(buildFastPayload(endpoint.name))

    setTimeout(() => {
      recordStatus(200)
      if (res.destroyed) return
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'cache-control': 'no-store'
      })
      res.end(payload)
    }, endpoint.delayMs)
  })

  server.on('connection', (socket) => {
    sockets.add(socket)
    stats.activeConnections += 1
    if (stats.activeConnections > stats.peakConnections) {
      stats.peakConnections = stats.activeConnections
    }
    socket.on('close', () => {
      sockets.delete(socket)
      stats.activeConnections -= 1
      refreshBusinessPeak()
    })
  })

  function statsSnapshot () {
    return {
      peakConnections: stats.peakConnections,
      activeConnections: stats.activeConnections,
      peakBusinessConnections: stats.peakBusinessConnections,
      businessActiveConnections: stats.businessActiveConnections,
      totalRequests: stats.totalRequests,
      imageRequests: stats.imageRequests,
      imageBytesServed: stats.imageBytesServed,
      fault504Served: stats.fault504Served,
      statusCounts: Object.fromEntries(stats.statusCounts),
      pathCounts: Object.fromEntries(stats.pathCounts)
    }
  }

  return {
    server,
    stats: statsSnapshot,
    async listen (port = 0, host = '127.0.0.1') {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, resolve)
      })
      const address = server.address()
      return { port: address.port, host: address.address }
    },
    get origin () {
      const address = server.address()
      return `http://127.0.0.1:${address.port}`
    },
    async close () {
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

async function main () {
  const args = new Set(process.argv.slice(2))
  const portArg = process.argv.find((arg) => arg.startsWith('--port='))
  const port = portArg ? Number(portArg.split('=')[1]) : 0
  const fault = args.has('--fault-complaints-once')
  const harness = createScenarioServer({ faultComplaintsOnce: fault })
  const address = await harness.listen(port)
  // 就绪信号走 stdout 的第一行，编排器据此解析端口；其余日志走 stderr。
  process.stdout.write(`READY port=${address.port} host=${address.host} fault=${fault ? 1 : 0}\n`)

  const shutdown = async () => {
    await harness.close()
    // 独立服务子进程：关闭监听后显式退出，避免 keep-alive 套接字拖住事件循环。
    // eslint-disable-next-line n/no-process-exit
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`scenario-server failed: ${error?.stack ?? error}\n`)
    // eslint-disable-next-line n/no-process-exit
    process.exit(1)
  })
}

module.exports = { createScenarioServer }
