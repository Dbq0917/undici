#!/usr/bin/env node
// 首页十一个接口性能治理的一键验收器。
//
// 它会：
//   1. 拉起确定性模拟上游（11 接口 + 40 大图），统计服务端峰值连接数；
//   2. 分别在独立子进程里运行两种事故基线与优化方案（内存口径互不污染）；
//   3. 再拉起一个注入一次性 504 的上游，验证重试后 11 个接口一个不缺；
//   4. 对照任务的全部硬指标判定，打印中文报告，写 JSON 产物，失败时退出码 1。
//
// 用法：
//   node task/homepage-perf/verify.js          # 人类可读报告
//   node task/homepage-perf/verify.js --json   # 只输出 JSON（供测试/CI）

'use strict'

const { spawn } = require('node:child_process')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')

const HERE = __dirname
const SERVER_PATH = path.join(HERE, 'scenario-server.js')
const CLIENT_PATH = path.join(HERE, 'run-client.js')
const REPORT_PATH = path.join(HERE, '..', '..', 'artifacts', 'homepage-perf-report.json')

const JSON_ONLY = process.argv.includes('--json')

function log (message) {
  if (!JSON_ONLY) process.stdout.write(`${message}\n`)
}

function httpRequestJson (origin, requestPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const request = http.request(`${origin}${requestPath}`, { method }, (response) => {
      let raw = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { raw += chunk })
      response.on('end', () => {
        if (response.statusCode === 204 || raw === '') {
          resolve(null)
          return
        }
        try {
          resolve(JSON.parse(raw))
        } catch (error) {
          reject(new Error(`bad JSON from ${requestPath}: ${raw.slice(0, 200)}`))
        }
      })
    })
    request.on('error', reject)
    request.setTimeout(5000, () => request.destroy(new Error(`request ${requestPath} timeout`)))
    request.end()
  })
}

function startServer ({ fault = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH, '--port=0', ...(fault ? ['--fault-complaints-once'] : [])], {
      stdio: ['ignore', 'pipe', 'pipe']
    })

    let settled = false
    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      const match = /^READY port=(\d+) host=([^\s]+) fault=(\d+)/.exec(line.trim())
      if (match && !settled) {
        settled = true
        resolve({
          child,
          origin: `http://127.0.0.1:${match[1]}`,
          port: Number(match[1])
        })
      }
    })
    child.stderr.on('data', (chunk) => {
      if (!JSON_ONLY) process.stderr.write(`[server${fault ? ':fault' : ''}] ${chunk}`)
    })
    child.on('exit', (code, signal) => {
      if (!settled) {
        settled = true
        reject(new Error(`scenario server exited before ready (code=${code} signal=${signal})`))
      }
    })
    child.on('error', reject)
    setTimeout(() => {
      if (!settled) {
        settled = true
        reject(new Error('scenario server ready timeout'))
      }
    }, 15000).unref?.()
  })
}

async function stopServer (server) {
  if (!server) return
  await new Promise((resolve) => {
    server.child.once('exit', resolve)
    server.child.kill('SIGTERM')
    setTimeout(() => {
      if (!server.child.killed) server.child.kill('SIGKILL')
    }, 5000).unref?.()
  })
}

function runClient (mode, origin, { rounds = 3 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--expose-gc',
      CLIENT_PATH,
      `--origin=${origin}`,
      `--mode=${mode}`,
      `--rounds=${rounds}`,
      '--json'
    ], { stdio: ['ignore', 'pipe', 'pipe'] })

    let stdout = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => {
      if (!JSON_ONLY) process.stderr.write(`[client:${mode}] ${chunk}`)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      const parsed = (() => {
        try {
          return JSON.parse(stdout)
        } catch {
          const start = stdout.indexOf('{')
          const end = stdout.lastIndexOf('}')
          if (start !== -1 && end > start) {
            try {
              return JSON.parse(stdout.slice(start, end + 1))
            } catch {
              return null
            }
          }
          return null
        }
      })()
      if (!parsed) {
        reject(new Error(`client mode=${mode} produced no JSON (exit=${code})\nstdout: ${stdout.slice(0, 1000)}`))
        return
      }
      parsed.exitCode = code
      resolve(parsed)
    })
  })
}

function formatMiB (bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

function printHumanReport (report) {
  const { baselineHol, baselineWide, optimized, resilience } = report
  const bar = '========================================'
  log('')
  log(bar)
  log(' 首页十一个接口 · 并发/内存/连接/确定性 验收报告')
  log(bar)

  log('')
  log('【基线 A】4 通道 × 每条 pipelining=10（复现队头阻塞）')
  if (baselineHol?.summary) {
    log(`  快查询样本 ${baselineHol.summary.fastCount} 个：P50=${baselineHol.summary.fastP50Ms}ms  P95=${baselineHol.summary.fastP95Ms}ms  Max=${baselineHol.summary.fastMaxMs}ms`)
    log(`  三轮首屏总时长：${baselineHol.rounds.map((round) => `${round.firstScreenMs}ms`).join(' / ')}`)
  }
  if (baselineHol?.holProbe) {
    const probe = baselineHol.holProbe
    log(`  单连接管道探针（报表队首 + 9 快查询同通道 ×${probe.iterations} 轮）：快查询 P50=${probe.fastP50Ms}ms  范围 ${probe.fastMinMs}~${probe.fastMaxMs}ms（事故值 ~264ms）`)
  }

  log('')
  log('【基线 B】32 通道 + 40 张大图响应体全量常驻（复现内存/连接失控）')
  if (baselineWide) {
    log(`  峰值业务上游连接：${baselineWide.serverStats?.peakBusinessConnections ?? baselineWide.serverStats?.peakConnections ?? '?'} 条（硬上限 16）`)
    log(`  常驻大图字符串：${formatMiB(baselineWide.retainedBytes ?? 0)}（事故值约 92MB）`)
    log(`  基线进程 heapUsed=${formatMiB(baselineWide.memory?.heapUsedBytes ?? 0)}  RSS=${formatMiB(baselineWide.memory?.rssBytes ?? 0)}`)
  }

  log('')
  log('【优化方案】connections=16 · pipelining=1 · 大图流式排空 · 504 有界重试 · 预热后三连开')
  if (optimized?.metrics) {
    const metrics = optimized.metrics
    log(`  三次首屏：${metrics.runsMs.map((ms) => `${ms}ms`).join(' / ')}`)
    log(`  极差 ${metrics.spreadMs}ms（确定性门限 60ms）  最差首屏 ${metrics.worstFirstScreenMs}ms（SLA 800ms）`)
    log(`  快查询 P50=${metrics.fastP50Ms}ms（门限 30）  P95=${metrics.fastP95Ms}ms  Max=${metrics.fastMaxMs}ms（门限 100）`)
    log(`  客户端常驻内存 resident=${metrics.residentMiB} MiB（heapUsed ${metrics.heapUsedMiB} MiB + external，门限 40）  峰值业务上游连接=${metrics.peakConnections}（门限 16）`)
  }
  for (const check of optimized?.checks ?? []) {
    log(`  ${check.pass ? 'PASS' : 'FAIL'}  ${check.id}${check.detail ? `  ${JSON.stringify(check.detail)}` : ''}`)
  }

  log('')
  log('【故障演练】上游对 /api/complaints 注入一次 504')
  if (resilience) {
    const complaints = resilience.results?.find((result) => result.name === 'complaints')
    log(`  complaints 最终 status=${complaints?.status} attempts=${complaints?.attempts}，重试次数=${resilience.counters?.retries ?? 0}`)
    log(`  11 个接口齐全：${resilience.allPresent ? 'YES' : 'NO'}；504 已恢复：${resilience.recovered504 ? 'YES' : 'NO'}`)
    log(`  ${resilience.ok ? 'PASS' : 'FAIL'}  resilience`)
  }

  log('')
  log(bar)
  log(report.overallOk ? ' 结论：全部硬指标通过（ALL GATES PASS）' : ' 结论：存在未通过门限（SEE FAIL ABOVE）')
  log(bar)
  log('')
}

async function main () {
  const startedAt = Date.now()
  let normalServer
  let faultServer
  const report = {
    task: 'homepage-fanout-perf',
    generatedAt: new Date().toISOString(),
    gates: require('./endpoints').GATES,
    overallOk: false
  }

  try {
    log('[verify] starting deterministic upstream ...')
    normalServer = await startServer({ fault: false })
    log(`[verify] upstream ready at ${normalServer.origin}`)

    await httpRequestJson(normalServer.origin, '/__reset')
    report.baselineHol = await runClient('baseline-hol', normalServer.origin, { rounds: 3 })
    report.baselineHol.serverStats = await httpRequestJson(normalServer.origin, '/__stats')

    await httpRequestJson(normalServer.origin, '/__reset')
    report.baselineWide = await runClient('baseline-wide', normalServer.origin)
    report.baselineWide.serverStats = await httpRequestJson(normalServer.origin, '/__stats')

    await httpRequestJson(normalServer.origin, '/__reset')
    report.optimized = await runClient('optimized', normalServer.origin, { rounds: 3 })
    report.optimized.serverStats = await httpRequestJson(normalServer.origin, '/__stats')

    log('[verify] starting fault-injection upstream (one 504 on /api/complaints) ...')
    faultServer = await startServer({ fault: true })
    report.resilience = await runClient('resilience', faultServer.origin)
    report.resilience.serverStats = await httpRequestJson(faultServer.origin, '/__stats')

    report.elapsedMs = Date.now() - startedAt
    report.overallOk = report.optimized?.ok === true && report.resilience?.ok === true

    try {
      fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true })
      fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`)
    } catch (error) {
      process.stderr.write(`[verify] could not write report artifact: ${error.message}\n`)
    }

    if (JSON_ONLY) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      printHumanReport(report)
      log(`[verify] JSON report written to ${path.relative(process.cwd(), REPORT_PATH)}`)
    }

    process.exitCode = report.overallOk ? 0 : 1
  } catch (error) {
    report.fatalError = error?.stack ?? String(error)
    if (JSON_ONLY) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      process.stderr.write(`[verify] fatal: ${error?.stack ?? error}\n`)
    }
    process.exitCode = 1
  } finally {
    await stopServer(faultServer)
    await stopServer(normalServer)
  }
}

main()
