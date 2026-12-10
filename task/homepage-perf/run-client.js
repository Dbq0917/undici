// 单场景客户端运行器：被 verify.js 以子进程方式拉起，也可手动运行。
// 用法：
//   node --expose-gc task/homepage-perf/run-client.js --mode=optimized \
//     --origin=http://127.0.0.1:<port> --rounds=3 --json

'use strict'

const http = require('node:http')

const { createHomepageLoader } = require('./homepage-client')
const { runBaselineHol, runBaselineWide } = require('./baseline-client')
const { summarizeLatencies, GATES } = require('./endpoints')

function fetchServerStats (origin) {
  return new Promise((resolve, reject) => {
    const request = http.get(`${origin}/__stats`, (response) => {
      let raw = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { raw += chunk })
      response.on('end', () => {
        try {
          resolve(JSON.parse(raw))
        } catch (error) {
          reject(error)
        }
      })
    })
    request.on('error', reject)
    request.setTimeout(2000, () => request.destroy(new Error('stats timeout')))
  })
}

function parseArgs (argv) {
  const args = { rounds: 3, json: false }
  for (const arg of argv) {
    if (arg.startsWith('--origin=')) args.origin = arg.slice('--origin='.length)
    else if (arg.startsWith('--mode=')) args.mode = arg.slice('--mode='.length)
    else if (arg.startsWith('--rounds=')) args.rounds = Number(arg.slice('--rounds='.length))
    else if (arg === '--json') args.json = true
  }
  return args
}

function measureMemory () {
  if (typeof global.gc === 'function') {
    global.gc()
    global.gc()
  }
  const memory = process.memoryUsage()
  return {
    heapUsedBytes: memory.heapUsed,
    heapTotalBytes: memory.heapTotal,
    externalBytes: memory.external,
    rssBytes: memory.rss,
    gcExposed: typeof global.gc === 'function'
  }
}

function evaluateOptimized (report) {
  const checks = []
  const add = (id, pass, detail) => checks.push({ id, pass: Boolean(pass), detail })

  const roundFirstScreens = report.rounds.map((round) => round.firstScreenMs)
  const worstFirstScreen = Math.max(...roundFirstScreens)
  const spread = Number((Math.max(...roundFirstScreens) - Math.min(...roundFirstScreens)).toFixed(2))

  add('all-eleven-present-every-round', report.rounds.every((round) =>
    round.results.length === 11 && round.results.every((result) => result.status === 200)))
  add('first-screen-under-800ms', worstFirstScreen <= GATES.firstScreenMs, {
    worstFirstScreenMs: worstFirstScreen,
    limitMs: GATES.firstScreenMs
  })
  add('fast-p50-under-30ms', report.summary.fastP50Ms <= GATES.fastP50Ms, {
    fastP50Ms: report.summary.fastP50Ms,
    limitMs: GATES.fastP50Ms,
    samples: report.summary.fastCount
  })
  add('fast-max-under-100ms', report.summary.fastMaxMs <= GATES.fastMaxMs, {
    fastMaxMs: report.summary.fastMaxMs,
    limitMs: GATES.fastMaxMs
  })
  add('stability-spread-under-60ms', spread <= GATES.stabilitySpreadMs, {
    spreadMs: spread,
    runsMs: roundFirstScreens,
    limitMs: GATES.stabilitySpreadMs
  })
  const residentBytes = report.memory.heapUsedBytes + report.memory.externalBytes
  add('resident-memory-under-40mb', residentBytes <= GATES.residentMemoryBytes, {
    residentMiB: Number((residentBytes / 1024 / 1024).toFixed(2)),
    heapUsedBytes: report.memory.heapUsedBytes,
    heapUsedMiB: Number((report.memory.heapUsedBytes / 1024 / 1024).toFixed(2)),
    externalMiB: Number((report.memory.externalBytes / 1024 / 1024).toFixed(2)),
    limitMiB: 40
  })
  const peakBusiness = report.serverStats?.peakBusinessConnections ?? report.serverStats?.peakConnections
  add('connection-cap-16', peakBusiness <= GATES.maxUpstreamConnections, {
    peakBusinessConnections: peakBusiness,
    peakAllConnections: report.serverStats?.peakConnections,
    limit: GATES.maxUpstreamConnections
  })

  report.checks = checks
  report.ok = checks.every((check) => check.pass)
  report.metrics = {
    runsMs: roundFirstScreens,
    spreadMs: spread,
    worstFirstScreenMs: worstFirstScreen,
    fastP50Ms: report.summary.fastP50Ms,
    fastP95Ms: report.summary.fastP95Ms,
    fastMaxMs: report.summary.fastMaxMs,
    heapUsedMiB: Number((report.memory.heapUsedBytes / 1024 / 1024).toFixed(2)),
    residentMiB: Number((residentBytes / 1024 / 1024).toFixed(2)),
    peakConnections: peakBusiness ?? null
  }
  return report
}

async function runOptimized (origin, rounds) {
  const loader = createHomepageLoader({ origin })
  const startedAt = performance.now()
  let report
  try {
    process.stderr.write('[run-client] warmup (establish keep-alive channels + drain images)\n')
    await loader.warmup()

    const roundReports = []
    const allRecords = []
    for (let round = 0; round < rounds; round += 1) {
      process.stderr.write(`[run-client] measured open ${round + 1}/${rounds}\n`)
      const opened = await loader.openHomepage({ images: true })
      roundReports.push({
        round: round + 1,
        firstScreenMs: opened.firstScreenMs,
        images: opened.images,
        results: opened.results.map((result) => ({
          name: result.name,
          group: result.group,
          status: result.status,
          attempts: result.attempts,
          ms: result.ms
        }))
      })
      for (const result of opened.results) {
        allRecords.push({ name: result.name, group: result.group, ms: result.ms })
      }
    }

    report = {
      mode: 'optimized',
      origin,
      rounds: roundReports,
      summary: summarizeLatencies(allRecords),
      memory: measureMemory(),
      counters: { ...loader.counters, retriedEndpoints: [...loader.counters.retriedEndpoints] },
      wallMs: Number((performance.now() - startedAt).toFixed(2))
    }
  } finally {
    await loader.close()
  }
  report.serverStats = await fetchServerStats(origin)
  return evaluateOptimized(report)
}

async function runResilience (origin) {
  const loader = createHomepageLoader({ origin, maxAttempts: 3, retryBackoffMs: 10 })
  try {
    const opened = await loader.openHomepage({ images: false })
    const complaints = opened.results.find((result) => result.name === 'complaints')
    const report = {
      mode: 'resilience',
      origin,
      firstScreenMs: opened.firstScreenMs,
      results: opened.results.map((result) => ({
        name: result.name,
        group: result.group,
        status: result.status,
        attempts: result.attempts,
        ms: result.ms,
        error: result.error ?? null
      })),
      counters: { ...loader.counters, retriedEndpoints: [...loader.counters.retriedEndpoints] },
      recovered504: complaints?.status === 200 && complaints?.attempts >= 2,
      allPresent: opened.results.length === 11 && opened.results.every((result) => result.status === 200)
    }
    report.ok = report.allPresent && report.recovered504 && loader.counters.retries >= 1
    return report
  } finally {
    await loader.close()
  }
}

async function runBaselineHolMode (origin, rounds) {
  const baseline = await runBaselineHol(origin, { rounds })
  const summary = summarizeLatencies(baseline.records)
  return {
    mode: 'baseline-hol',
    origin,
    rounds: baseline.rounds.map((round) => ({
      round: round.round,
      firstScreenMs: round.firstScreenMs
    })),
    summary,
    holProbe: {
      fastP50Ms: baseline.holProbe.fastP50Ms,
      fastMaxMs: baseline.holProbe.fastMaxMs,
      fastMinMs: baseline.holProbe.fastMinMs,
      fastSampleCount: baseline.holProbe.fastSampleCount,
      iterations: baseline.holProbe.iterations
    }
  }
}

async function runBaselineWideMode (origin) {
  return runBaselineWide(origin)
}

async function main () {
  const args = parseArgs(process.argv.slice(2))
  if (!args.origin || !args.mode) {
    process.stderr.write('usage: run-client.js --origin=<url> --mode=<optimized|resilience|baseline-hol|baseline-wide> [--rounds=N] [--json]\n')
    throw new Error('missing required --origin or --mode arguments')
  }

  let report
  switch (args.mode) {
    case 'optimized':
      report = await runOptimized(args.origin, args.rounds)
      break
    case 'resilience':
      report = await runResilience(args.origin)
      break
    case 'baseline-hol':
      report = await runBaselineHolMode(args.origin, args.rounds)
      break
    case 'baseline-wide':
      report = await runBaselineWideMode(args.origin)
      break
    default:
      throw new Error(`unknown mode ${args.mode}`)
  }

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
}

main().catch((error) => {
  const failure = { mode: 'error', error: error?.stack ?? String(error), ok: false }
  process.stdout.write(`${JSON.stringify(failure, null, 2)}\n`)
  // CLI 子进程：池中可能还有 keep-alive 句柄，显式退出保证编排器及时收到 close。
  // eslint-disable-next-line n/no-process-exit
  process.exit(1)
})

module.exports = { parseArgs, measureMemory, evaluateOptimized }
