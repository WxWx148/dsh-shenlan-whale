/**
 * 「换号只改设置」的用例。
 *
 * 真实事故：老号被封，设置里换成新 QQ 号之后，面板停在
 * 「登录成功，等通道连上」—— 登录确实成功了，但 NapCat 的 OneBot 网络配置
 * **是按号分开存的**（onebot11_<QQ>.json），新号那份里一个服务端都没有，
 * 所以 3001 没人监听，插件永远连不上。
 *
 * 用户的预期很简单：换号只改设置里的号，别的都跟着走。
 * 所以这里把 ensureOneBotServer 的四种情形都钉住。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ensureOneBotServer, onebotConfigPath } from '../channel/index.mjs'

let passed = 0
const failed = []
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed.push({ name, error })
    console.log(`  ✗ ${name}\n    ${error.message}`)
  }
}

const WS = 'ws://127.0.0.1:3001'
const TOKEN = 'aaeec76b4f3a4260366d54bbf16f5de6'
const NEW_QQ = '1778404529'

/** 造一个假安装目录：<tmp>/config/onebot11.json（模板）+ <tmp>/napcat/config/ */
function makeInstall() {
  const root = mkdtempSync(path.join(tmpdir(), 'whale-onebot-'))
  mkdirSync(path.join(root, 'config'), { recursive: true })
  mkdirSync(path.join(root, 'napcat', 'config'), { recursive: true })
  writeFileSync(path.join(root, 'config', 'onebot11.json'), JSON.stringify({
    network: { httpServers: [], httpSseServers: [], httpClients: [], websocketServers: [], websocketClients: [], plugins: [] },
    musicSignUrl: '',
    enableLocalFile2Url: false,
    parseMultMsg: false,
    imageDownloadProxy: '',
    timeout: { baseTimeout: 10000, uploadSpeedKBps: 256, downloadSpeedKBps: 256, maxTimeout: 1800000 },
  }), 'utf8')
  return root
}

const read = (file) => JSON.parse(readFileSync(file, 'utf8'))

const dirs = []
const install = () => {
  const one = makeInstall()
  dirs.push(one)
  return one
}

check('新号还没有配置文件：照模板建一份，并把服务端写进去', () => {
  const root = install()
  const out = ensureOneBotServer({ install: root, uin: NEW_QQ, wsUrl: WS, token: TOKEN })
  assert.equal(out.ok, true)
  assert.equal(out.changed, true)
  assert.equal(out.reason, 'created')
  assert.equal(out.path, onebotConfigPath(root, NEW_QQ))
  const cfg = read(out.path)
  const servers = cfg.network.websocketServers
  assert.equal(servers.length, 1)
  assert.equal(servers[0].port, 3001)
  assert.equal(servers[0].token, TOKEN)
  assert.equal(servers[0].enable, true)
  assert.equal(servers[0].reportSelfMessage, true, '自己发的话也要能收到，否则会话里只剩一半')
  assert.equal(cfg.timeout.baseTimeout, 10000, '模板里的其它设置要保住，不能只留 network')
})

check('配置文件在、服务端是空的（换号后的常见状态）：追加一条', () => {
  const root = install()
  const file = onebotConfigPath(root, NEW_QQ)
  writeFileSync(file, JSON.stringify({ network: { websocketServers: [] }, musicSignUrl: '' }), 'utf8')
  const out = ensureOneBotServer({ install: root, uin: NEW_QQ, wsUrl: WS, token: TOKEN })
  assert.equal(out.reason, 'repaired')
  assert.equal(read(file).network.websocketServers.length, 1)
  assert.equal(read(file).musicSignUrl, '', '原有字段不能被抹掉')
})

check('服务端在但令牌不对：就地改回来（否则握手过不去）', () => {
  const root = install()
  const file = onebotConfigPath(root, NEW_QQ)
  writeFileSync(file, JSON.stringify({
    network: { websocketServers: [{ name: 'dsh-qq-fish', enable: true, host: '127.0.0.1', port: 3001, token: 'old-token' }] },
  }), 'utf8')
  const out = ensureOneBotServer({ install: root, uin: NEW_QQ, wsUrl: WS, token: TOKEN })
  assert.equal(out.changed, true)
  assert.equal(read(file).network.websocketServers[0].token, TOKEN)
})

check('端口跟着 wsUrl 走：设置里改成 3002，配置也改到 3002', () => {
  const root = install()
  ensureOneBotServer({ install: root, uin: NEW_QQ, wsUrl: WS, token: TOKEN })
  const out = ensureOneBotServer({ install: root, uin: NEW_QQ, wsUrl: 'ws://127.0.0.1:3002', token: TOKEN })
  assert.equal(out.port, 3002)
  assert.equal(read(out.path).network.websocketServers[0].port, 3002)
})

check('已经配好就不动文件（否则每次探活都写一遍盘）', () => {
  const root = install()
  const first = ensureOneBotServer({ install: root, uin: NEW_QQ, wsUrl: WS, token: TOKEN })
  const before = statSync(first.path).mtimeMs
  const second = ensureOneBotServer({ install: root, uin: NEW_QQ, wsUrl: WS, token: TOKEN })
  assert.equal(second.changed, false)
  assert.equal(second.reason, 'ok')
  assert.equal(statSync(first.path).mtimeMs, before)
})

check('没填 QQ 号 / 找不到安装目录：不动手，也不报成功', () => {
  const root = install()
  const noUin = ensureOneBotServer({ install: root, uin: '', wsUrl: WS, token: TOKEN })
  assert.equal(noUin.ok, false)
  assert.equal(noUin.reason, 'no-uin-or-install')
  const noInstall = ensureOneBotServer({ install: '', uin: NEW_QQ, wsUrl: WS, token: TOKEN })
  assert.equal(noInstall.ok, false)
})

check('号里夹了空格/非数字：按纯数字取文件名', () => {
  const root = install()
  const out = ensureOneBotServer({ install: root, uin: ' 1778404529 ', wsUrl: WS, token: TOKEN })
  assert.match(out.path, /onebot11_1778404529\.json$/)
})

for (const dir of dirs) rmSync(dir, { recursive: true, force: true })

console.log(`\n${failed.length ? '✗' : '✓'} 换号配置用例：${passed} 项通过`)
if (failed.length) {
  for (const { name, error } of failed) console.log(`  ${name}: ${error.message}`)
  process.exit(1)
}
