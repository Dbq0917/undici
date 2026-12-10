'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { spawn } = require('node:child_process')
const path = require('node:path')

const { createScenarioServer } = require('../task/homepage-perf/scenario-server')
const { createHomepageLoader } = require('../task/homepage-perf/homepage-client')
const { runHolHeadOfLineProbe } = require('../task/homepage-perf/baseline-client')
const {
  summarizeLatencies,
  GATES,
  HOMEPAGE_ENDPOINTS,
  IMAGE_COUNT,
  IMAGE_BYTES
} = require('../task/homepage-perf/endpoints')

const TASK_DIR = path.join(__dirname, '..', 'task', 'homepage-perf')
const VERIFY_CLI = path.join(TASK_DIR, 'verify.js')

function runVerifyCli () {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [VERIFY_CLI, '--json'], {
      cwd: path.join(__dirname, '..'),
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('verify.js timed out after 120s'))
    }, 120000)
    timer.unref?.()
    child.on('error', reject)
    child.on('close', () => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(stdout))
      } catch (error) {
        reject(new Error(`verify.js did not emit JSON: ${error.message}\nstderr:\n${stderr.slice(-2000)}`))
      }
    })
  })
}

test('optimized homepage fan-out meets all latency, completeness, stability, heap and connection gates', async () => {
  const server = createScenarioServer({})
  await server.listen(0)
  const loader = createHomepageLoader({ origin: server.origin })

  try {
    await loader.warmup()

    const runsMs = []
    const records = []
    for (let round = 0; round < 3; round += 1) {
      const opened = await loader.openHomepage({ images: true })

      assert.equal(opened.results.length, HOMEPAGE_ENDPOINTS.length, 'exactly eleven interfaces')
      assert.deepEqual(
        opened.results.map((result) => result.name).sort(),
        HOMEPAGE_ENDPOINTS.map((endpoint) => endpoint.name).sort(),
        'the same eleven interfaces every open'
      )
      for (const result of opened.results) {
        assert.equal(result.status, 200, `${result.name} must return 200`)
      }
      assert.equal(opened.images.count, IMAGE_COUNT)
      assert.equal(opened.images.bytes, IMAGE_COUNT * IMAGE_BYTES)

      runsMs.push(opened.firstScreenMs)
      for (const result of opened.results) {
        records.push({ name: result.name, group: result.group, ms: result.ms })
      }
    }

    const summary = summarizeLatencies(records)
    const worstRun = Math.max(...runsMs)
    const spread = Number((Math.max(...runsMs) - Math.min(...runsMs)).toFixed(2))

    assert.ok(worstRun <= GATES.firstScreenMs, `first screen ${worstRun}ms > ${GATES.firstScreenMs}ms`)
    assert.ok(spread <= 100, `three opens spread ${spread}ms is not deterministic enough`)
    assert.ok(summary.fastP50Ms <= GATES.fastP50Ms, `fast P50 ${summary.fastP50Ms}ms > ${GATES.fastP50Ms}ms`)
    assert.ok(summary.fastMaxMs <= GATES.fastMaxMs, `fast max ${summary.fastMaxMs}ms > ${GATES.fastMaxMs}ms`)
    assert.ok(
      server.stats().peakBusinessConnections <= GATES.maxUpstreamConnections,
      `peak upstream connections ${server.stats().peakBusinessConnections} > ${GATES.maxUpstreamConnections}`
    )

    if (typeof global.gc === 'function') {
      global.gc()
      global.gc()
      const memory = process.memoryUsage()
      const resident = memory.heapUsed + memory.external
      assert.ok(resident <= GATES.residentMemoryBytes, `client resident memory ${resident} > ${GATES.residentMemoryBytes}`)
    }
  } finally {
    await loader.close()
    await server.close()
  }
})

test('a one-shot 504 on the complaints endpoint is retried so all eleven interfaces still return', async () => {
  const server = createScenarioServer({ faultComplaintsOnce: true })
  await server.listen(0)
  const loader = createHomepageLoader({ origin: server.origin })

  try {
    const opened = await loader.openHomepage({ images: false })

    assert.equal(opened.results.length, 11)
    assert.ok(opened.results.every((result) => result.status === 200), 'every interface must be present')

    const complaints = opened.results.find((result) => result.name === 'complaints')
    assert.equal(complaints.status, 200)
    assert.equal(complaints.attempts, 2, 'first attempt gets the injected 504, second succeeds')
    assert.ok(loader.counters.retries >= 1)
    assert.equal(server.stats().fault504Served, 1)
  } finally {
    await loader.close()
    await server.close()
  }
})

test('single-connection pipelining behind the 200ms report reproduces the ~264ms fast-query P50', async () => {
  const server = createScenarioServer({})
  await server.listen(0)

  try {
    const probe = await runHolHeadOfLineProbe(server.origin, { iterations: 3 })

    assert.ok(
      probe.fastP50Ms >= 150,
      `head-of-line probe P50 ${probe.fastP50Ms}ms should stay blocked behind the 200ms report`
    )
    assert.ok(probe.fastMaxMs >= 200)
  } finally {
    await server.close()
  }
})

test('task/homepage-perf/verify.js reports every hard gate passing end to end', { timeout: 120000 }, async () => {
  const report = await runVerifyCli()

  assert.equal(report.overallOk, true, `verify failed: ${report.fatalError ?? JSON.stringify(report.optimized?.checks ?? report)}`)
  for (const check of report.optimized.checks) {
    assert.ok(check.pass, `${check.id} failed: ${JSON.stringify(check.detail)}`)
  }
  assert.equal(report.resilience.ok, true, '504 resilience gate failed')
})
