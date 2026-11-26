/**
 * tests/backends.test.mjs — 双后端选择与注入端进程管理。
 *
 * 这一层最容易出的两类错，都是「界面看着对、行为不对」：
 *   1. 切了模式却还用着上一个后端的令牌 —— 表现是「连不上」，不是「令牌不对」，
 *      用户会去查端口、查防火墙，就是查不到令牌；
 *   2. 两个后端同时活着 —— 都抢 3001，谁先起来谁占着，另一个报「在跑」却收不到消息。
 * 所以这里把「选哪个 / 用哪份令牌 / 切换顺序」钉成纯函数逐条测，
 * 进程那一侧只测「认不认得出目录」这种不需要真起进程的判断。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes, scryptSync } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  BACKEND,
  BACKEND_IDS,
  backendOf,
  activeEndpoint,
  otherBackend,
  switchPlan,
  watchdogPolicy,
  candidateDirs,
  inspectDir,
  resolveDir,
  SnowLumaRunner,
  webuiLoginState,
  DEFAULT_WEBUI_PORT,
} from '../channel/index.mjs'

let passed = 0
const failed = []

async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed.push({ name, error })
    console.log(`  ✗ ${name}\n    ${error?.message ?? error}`)
  }
}

console.log('\n双后端')

await check('默认是 napcat，脏值也当 napcat（不能因为拼错就连不上）', () => {
  assert.equal(backendOf({}), BACKEND.NAPCAT)
  assert.equal(backendOf({ channel: {} }), BACKEND.NAPCAT)
  assert.equal(backendOf({ channel: { backend: 'SnowLuma' } }), BACKEND.SNOWLUMA)
  assert.equal(backendOf({ channel: { backend: 'snow-luma' } }), BACKEND.NAPCAT)
  assert.equal(backendOf({ channel: { backend: 'napcat' } }), BACKEND.NAPCAT)
  assert.deepEqual(BACKEND_IDS, ['napcat', 'snowluma'])
  assert.equal(otherBackend('napcat'), 'snowluma')
  assert.equal(otherBackend('snowluma'), 'napcat')
})

await check('老配置（只有一个 token）不用迁移就能连上', () => {
  const one = activeEndpoint({ channel: { wsUrl: 'ws://127.0.0.1:3001', token: 'legacy' } })
  assert.equal(one.backend, 'napcat')
  assert.equal(one.wsUrl, 'ws://127.0.0.1:3001')
  assert.equal(one.token, 'legacy')
  assert.deepEqual(one.inherited, { wsUrl: true, token: true }, '要能看出用的是兜底值')
})

await check('各存一份：切模式就换令牌，不用用户复制', () => {
  const config = {
    channel: {
      wsUrl: 'ws://127.0.0.1:3001',
      token: 'fallback',
      backend: 'napcat',
      backends: {
        napcat: { wsUrl: '', token: 'nap-token' },
        snowluma: { wsUrl: 'ws://127.0.0.1:3002', token: 'sl-token' },
      },
    },
  }
  const a = activeEndpoint(config)
  assert.equal(a.token, 'nap-token')
  assert.equal(a.wsUrl, 'ws://127.0.0.1:3001', '这个后端没填地址就用兜底地址')
  config.channel.backend = 'snowluma'
  const b = activeEndpoint(config)
  assert.equal(b.token, 'sl-token')
  assert.equal(b.wsUrl, 'ws://127.0.0.1:3002')
  // 只改选择器，不该动用户的任何一份令牌
  assert.equal(config.channel.backends.napcat.token, 'nap-token')
})

await check('切换顺序：先停旧的、再起新的、最后重连', () => {
  const plan = switchPlan('napcat', 'snowluma')
  assert.equal(plan.changed, true)
  assert.deepEqual(plan.stop, ['napcat'])
  assert.deepEqual(plan.start, ['snowluma'])
  assert.equal(plan.steps.length, 3)
  assert.match(plan.steps[0], /停掉 napcat/)
  assert.match(plan.steps[2], /重连/)
  // 同一个模式不该被当成切换：那会平白停一次正在用的后端
  assert.equal(switchPlan('snowluma', 'snowluma').changed, false)
})

const root = mkdtempSync(path.join(tmpdir(), 'sl-backends-'))
const nativeName = process.platform === 'win32' ? 'node.exe' : 'node'

await check('目录判据看文件，不看名字：空目录必须报缺什么', () => {
  const empty = path.join(root, 'snowluma-empty')
  mkdirSync(empty, { recursive: true })
  const bad = inspectDir(empty)
  assert.equal(bad.ok, false)
  assert.deepEqual(bad.missing, ['index.mjs', nativeName])

  const good = path.join(root, 'snowluma-good')
  mkdirSync(path.join(good, 'native'), { recursive: true })
  writeFileSync(path.join(good, 'index.mjs'), '// entry')
  writeFileSync(path.join(good, nativeName), '')
  const info = inspectDir(good)
  assert.equal(info.ok, true)
  assert.equal(info.native, path.join(good, 'native'))
  assert.equal(info.initialized, false, '没有 config/webui.json 就是还没初始化')
  writeFileSync(path.join(good, nativeName), 'x')
  mkdirSync(path.join(good, 'config'), { recursive: true })
  writeFileSync(path.join(good, 'config', 'webui.json'), '{}')
  assert.equal(inspectDir(good).initialized, true)
})

await check('填了安装目录就只认它：填错要看得见，不能悄悄用另一个', () => {
  const missing = path.join(root, 'not-here')
  const result = resolveDir({ channel: { snowlumaDir: missing } })
  assert.equal(result.ok, false)
  assert.equal(result.dir, missing)
  assert.match(result.error, /目录用不了/)
  assert.equal(result.tried.length, 1, '填了目录就不要再偷偷试别的候选')
})

await check('候选目录：配置优先，且去重保序', () => {
  const list = candidateDirs({ channel: { snowlumaDir: 'X:/one' } })
  assert.equal(list[0], 'X:/one')
  assert.equal(new Set(list).size, list.length, '不能有重复候选')
})

await check('诊断说人话：没装 / 没跑 / 第一次启动 / lite 版各不相同', () => {
  const runner = new SnowLumaRunner({ config: { channel: { snowlumaDir: 'X:/none' } }, log: () => {} })
  const missing = runner.diagnose()
  assert.equal(missing.ok, false)
  assert.match(missing.hints[0], /SnowLuma 安装目录/)

  // 直接摆快照，不去真起进程：这里要测的是「话怎么说」，不是「进程怎么起」
  const stage = (patch) => {
    runner.last = { dir: 'D:/sl', ok: true, running: false, webuiUp: false, port: 5099, native: 'D:/sl/native', initialized: true, error: '', at: Date.now(), ...patch }
    return runner.diagnose()
  }
  assert.match(stage({}).hints.join('\n'), /没在跑/)
  assert.match(stage({ running: true, webuiUp: true }).hints.join('\n'), /接入 QQ 进程/)
  assert.match(stage({ running: true, webuiUp: true, initialized: false }).hints.join('\n'), /第一次启动/)
  assert.match(stage({ running: true, webuiUp: true, native: '' }).hints.join('\n'), /lite/)
})

await check('管理端口：脏值回落 5099，不去连一个不存在的端口', () => {
  const bad = new SnowLumaRunner({ config: { channel: { snowlumaPort: 'abc' } }, log: () => {} })
  assert.equal(bad.port, DEFAULT_WEBUI_PORT)
  const ok = new SnowLumaRunner({ config: { channel: { snowlumaPort: '6001' } }, log: () => {} })
  assert.equal(ok.port, 6001)
})

await check('ensure：目录不存在时直接说清楚，不去 spawn', async () => {
  const runner = new SnowLumaRunner({ config: { channel: { snowlumaDir: path.join(root, 'nope') } }, log: () => {} })
  const result = await runner.ensure({ reason: 'switch' })
  assert.equal(result.ok, false)
  assert.match(result.error, /目录/)
})

await check('WebUI 密码能不能用，靠本地算一遍哈希核对', () => {
  const dir = path.join(root, 'sl-pass')
  mkdirSync(path.join(dir, 'config'), { recursive: true })
  // 还没初始化：不是「错」，是「这份会在它第一次启动时写进去」
  assert.equal(webuiLoginState(dir, 'Shenlan-Test-2026').state, 'not-initialized')

  const password = 'Shenlan-Test-2026'
  const salt = randomBytes(16)
  // 和 SnowLuma 自己那份 hashPassword 保持同一组参数，算出来才对得上
  const hash = scryptSync(password, salt, 64, { N: 16_384, r: 8, p: 1 })
  writeFileSync(
    path.join(dir, 'config', 'webui.json'),
    JSON.stringify({ passwordHash: hash.toString('hex'), passwordSalt: salt.toString('hex') }),
    'utf8',
  )
  assert.equal(webuiLoginState(dir, password).state, 'match')
  assert.equal(webuiLoginState(dir, password + 'x').state, 'mismatch')
  assert.equal(webuiLoginState(dir, '').state, 'empty')

  // 读不懂的文件不许猜成「能用」：面板上写错密码比不写更坑人
  writeFileSync(path.join(dir, 'config', 'webui.json'), 'not json', 'utf8')
  assert.equal(webuiLoginState(dir, password).state, 'unknown')
})

await check('面板问 WebUI 密码：连明文一起回，但不进快照', () => {
  const dir = path.join(root, 'sl-pass')
  const runner = new SnowLumaRunner({ config: { channel: { snowlumaDir: dir, snowlumaPassword: 'Shenlan-Test-2026', snowlumaPort: '5099' } }, log: () => {} })
  const info = runner.webuiLogin()
  assert.equal(info.password, 'Shenlan-Test-2026')
  assert.equal(info.port, 5099)
  // 快照会被反复序列化、也可能进日志：明文只走 webuiLogin() 这一条路
  assert.doesNotMatch(JSON.stringify(runner.snapshot()), /Shenlan-Test-2026/)
})

await check('接入状态问它自己的 API：「进程在跑」不等于「接上了 QQ」', async () => {
  const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })
  const fetch = async (url) => {
    if (url.endsWith('/api/login')) return reply({ token: 't1' })
    if (url.endsWith('/api/processes')) {
      return reply({ list: [{ pid: 9, injected: false, connected: false, loggedIn: false, uin: '0', status: 'available' }] })
    }
    if (url.endsWith('/api/connections')) return reply({ list: [] })
    return reply({}, 404)
  }
  const runner = new SnowLumaRunner({ config: { channel: { snowlumaPort: 5099, snowlumaPassword: 'pw' } }, fetch, log: () => {} })
  const link = await runner.linkState(true)
  assert.equal(link.ok, true)
  assert.equal(link.qq.pid, 9)
  assert.equal(link.qq.injected, false, '没注入就是没注入，不许按「进程在」报成功')
  assert.equal(link.clients, 0)
  assert.equal(runner.linkSnapshot().qq.status, 'available')
})

await check('面板快照由只读轮询刷新：宿主重启后不再停在旧值', async () => {
  const dir = path.join(root, 'snowluma-poll')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'index.mjs'), '// entry')
  writeFileSync(path.join(dir, nativeName), '')
  let probes = 0
  const runner = new SnowLumaRunner({
    config: { channel: { snowlumaDir: dir, snowlumaPort: 5099 } },
    probe: async () => { probes += 1; return true },
    // 不碰本机那个真的 5099：只读链路也要在测试里断干净
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    log: () => {},
  })
  assert.equal(runner.snapshot().at, 0, '起始是空快照，复现宿主重启后的面板')
  runner.startPolling(20)
  // 首次 poll 要查一次进程（Windows 上是一次 PowerShell），给足时间等它落地
  for (let i = 0; i < 100 && runner.snapshot().at === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.ok(probes >= 1, '定时器必须自己去探活')
  assert.ok(runner.snapshot().at > 0, '快照必须被刷新，不能停在初始值')
  runner.stopPolling()
  runner.last.at = 0
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(runner.snapshot().at, 0, '停掉以后不许再刷新')
})

await check('接入：挑没注入的那个 QQ，POST /load，变成已登录才算成功', async () => {
  const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })
  let loaded = false
  const posts = []
  const fetch = async (url, options = {}) => {
    const method = options.method || 'GET'
    if (url.endsWith('/api/login')) return reply({ token: 't1' })
    if (url.includes('/api/processes/') && url.endsWith('/load')) {
      posts.push({ url, method })
      loaded = true
      return reply({ success: true })
    }
    if (url.endsWith('/api/processes')) {
      return reply({
        list: [
          loaded
            ? { pid: 9, injected: true, connected: true, loggedIn: true, uin: '500000001', status: 'online' }
            : { pid: 9, injected: false, connected: false, loggedIn: false, uin: '0', status: 'available' },
        ],
      })
    }
    if (url.endsWith('/api/connections')) {
      return reply({
        list: loaded ? [{ uin: '500000001', adapters: [{ kind: 'wsServer', status: 'ok', detail: '1 个客户端' }] }] : [],
      })
    }
    return reply({}, 404)
  }
  const runner = new SnowLumaRunner({ config: { channel: { snowlumaPort: 5099, snowlumaPassword: 'pw' } }, fetch, log: () => {} })
  const result = await runner.attach()
  assert.equal(result.ok, true)
  assert.equal(result.uin, '500000001')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].method, 'POST')
  assert.match(posts[0].url, /\/api\/processes\/9\/load$/)
  assert.equal(result.clients, 1, 'OneBot 客户端数也要一起带回来：那才是「真的通了」')
})

await check('没填 WebUI 密码：接入状态说「问不到」，不猜成「没接入」', async () => {
  const runner = new SnowLumaRunner({ config: { channel: { snowlumaPort: 5099, snowlumaPassword: '' } }, fetch: async () => { throw new Error('不该发请求') }, log: () => {} })
  const link = await runner.linkState(true)
  assert.equal(link.ok, false)
  assert.match(String(link.error), /WebUI 密码/)
})

await check('自动接入失败后两分钟内不再试：反复注入会让 QQ 崩', async () => {
  const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })
  let loads = 0
  const fetch = async (url) => {
    if (url.endsWith('/api/login')) return reply({ token: 't1' })
    if (url.endsWith('/load')) {
      loads += 1
      return reply({ success: false, error: '注入失败' })
    }
    if (url.endsWith('/api/processes')) {
      return reply({ list: [{ pid: 9, injected: false, connected: false, loggedIn: false, uin: '0', status: 'available' }] })
    }
    if (url.endsWith('/api/connections')) return reply({ list: [] })
    return reply({}, 404)
  }
  const runner = new SnowLumaRunner({
    config: { channel: { backend: 'snowluma', snowlumaPort: 5099, snowlumaPassword: 'pw' } },
    fetch,
    log: () => {},
  })
  const first = await runner.autoAttach()
  assert.equal(first.ok, false)
  const second = await runner.autoAttach()
  assert.equal(second, null, '冷却期内不许再注入一次')
  assert.equal(loads, 1, '只允许真的 load 一次')
})

await check('watchdog 该不该动手：开机没点过就别动，连上过再掉必须救', () => {
  // 默认自动模式：协议端归插件管
  assert.equal(watchdogPolicy({ channel: {} }, false), 'auto')
  assert.equal(watchdogPolicy({ channel: { autoStartBackend: true } }, false), 'auto')
  // 手动模式 + 从没连上过：这不是故障，是用户还没点「启动」
  assert.equal(watchdogPolicy({ channel: { autoStartBackend: false } }, false), 'idle')
  // 手动模式 + 这次连上过：你亲手点起来的，崩了要接住
  assert.equal(watchdogPolicy({ channel: { autoStartBackend: false } }, true), 'rescue')
  // 切回自动模式后，连上没连上都归它管
  assert.equal(watchdogPolicy({ channel: { autoStartBackend: true } }, true), 'auto')
})

console.log(`\n${failed.length ? '✗' : '✓'} 双后端用例：${passed} 项通过`)
if (failed.length) {
  for (const { name, error } of failed) console.log(`  ${name}: ${error.message}`)
  process.exit(1)
}
rmSync(root, { recursive: true, force: true })
