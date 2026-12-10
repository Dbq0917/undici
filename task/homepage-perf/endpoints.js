// 首页十一个接口与四十张江湖大图的确定性场景定义。
//
// 数字全部来自事故描述，且时序固定（不使用随机抖动），
// 这样三次连开的差异只来自客户端调度，而不是上游噪声。

'use strict'

const FAST_DELAY_MS = 15
const REPORT_DELAY_MS = 200
const COMPLAINTS_DELAY_MS = 15
const FAULT_504_DELAY_MS = 5

const IMAGE_COUNT = 40
// 40 * 2_300_000 = 92_000_000 字节 ≈ 92 MB，对应事故里常驻堆的大图响应体。
const IMAGE_BYTES = 2_300_000

// 1（慢报表） + 1（客服投诉单，故障演练端点） + 9（快查询） = 11。
const HOMEPAGE_ENDPOINTS = [
  { name: 'report', path: '/api/report', delayMs: REPORT_DELAY_MS, group: 'slow' },
  { name: 'complaints', path: '/api/complaints', delayMs: COMPLAINTS_DELAY_MS, group: 'flake' },
  { name: 'feed', path: '/api/feed', delayMs: FAST_DELAY_MS, group: 'fast' },
  { name: 'banner', path: '/api/banner', delayMs: FAST_DELAY_MS, group: 'fast' },
  { name: 'notice', path: '/api/notice', delayMs: FAST_DELAY_MS, group: 'fast' },
  { name: 'user', path: '/api/user', delayMs: FAST_DELAY_MS, group: 'fast' },
  { name: 'cart', path: '/api/cart', delayMs: FAST_DELAY_MS, group: 'fast' },
  { name: 'coupon', path: '/api/coupon', delayMs: FAST_DELAY_MS, group: 'fast' },
  { name: 'order', path: '/api/order', delayMs: FAST_DELAY_MS, group: 'fast' },
  { name: 'message', path: '/api/message', delayMs: FAST_DELAY_MS, group: 'fast' },
  { name: 'config', path: '/api/config', delayMs: FAST_DELAY_MS, group: 'fast' }
]

const ENDPOINTS_BY_PATH = new Map(HOMEPAGE_ENDPOINTS.map((endpoint) => [endpoint.path, endpoint]))

const FAST_ENDPOINTS = HOMEPAGE_ENDPOINTS.filter((endpoint) => endpoint.group === 'fast')

// 验收阈值，与任务要求一一对应。
const GATES = {
  firstScreenMs: 800, // 十一个接口全部回来的总时限
  fastP50Ms: 30, // 并发下九个快查询的 P50
  fastMaxMs: 100, // 慢报表在飞时，任意快查询不得被拖过 100ms
  heapUsedBytes: 40 * 1024 * 1024, // V8 堆存活字节上限
  // Node 24 把大块响应体的 backing store 计入 external，因此“常驻堆”口径取
  // heapUsed + external，对应事故里四十张图响应体常驻的 92MB。
  residentMemoryBytes: 40 * 1024 * 1024,
  maxUpstreamConnections: 16, // 上游连接数硬上限
  stabilitySpreadMs: 60 // 三次连开首屏时间的最大极差（确定性）
}

function percentile (samples, p) {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[index]
}

function summarizeLatencies (records) {
  const fastSamples = []
  const perEndpoint = new Map()
  for (const record of records) {
    if (record.group === 'fast') fastSamples.push(record.ms)
    const list = perEndpoint.get(record.name) ?? []
    list.push(record.ms)
    perEndpoint.set(record.name, list)
  }
  return {
    fastCount: fastSamples.length,
    fastP50Ms: Number(percentile(fastSamples, 50).toFixed(2)),
    fastP95Ms: Number(percentile(fastSamples, 95).toFixed(2)),
    fastMaxMs: Number(Math.max(0, ...fastSamples).toFixed(2)),
    perEndpoint: Object.fromEntries([...perEndpoint].map(([name, values]) => [
      name,
      {
        p50Ms: Number(percentile(values, 50).toFixed(2)),
        maxMs: Number(Math.max(...values).toFixed(2))
      }
    ]))
  }
}

module.exports = {
  FAST_DELAY_MS,
  REPORT_DELAY_MS,
  FAULT_504_DELAY_MS,
  IMAGE_COUNT,
  IMAGE_BYTES,
  HOMEPAGE_ENDPOINTS,
  ENDPOINTS_BY_PATH,
  FAST_ENDPOINTS,
  GATES,
  percentile,
  summarizeLatencies
}
