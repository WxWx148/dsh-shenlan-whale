/**
 * 掉线补回用例。
 *
 * 这条链路最怕的不是补不到，而是「补重了」或「把补回来的当成新消息再回一遍」：
 *   - 同一段历史在每次重连都被追加一次 → 聊天记录里同一句越来越多；
 *   - 补回来的消息触发回复 → 对着几小时前的话突然接一句。
 * 所以这里断言三件事：只补空档、按 messageId 去重、只写事件不走回复。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Runtime } from '../app/index.mjs'
import { backfillMissed } from '../channel/index.mjs'
import { KIND, SCOPE, SOURCE } from '../facts/index.mjs'

let passed = 0
const failed = []
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed.push({ name, error })
    console.log(`  ✗ ${name}`)
  }
}

const BASE = new Date(2026, 9, 30, 18, 0, 0).getTime()
const OWNER = '200000001'
const dirs = []
function open() {
  const dir = mkdtempSync(path.join(tmpdir(), 'backfill-'))
  dirs.push(dir)
  return { dir, runtime: new Runtime({ dir, now: () => BASE }) }
}

/** 往事件流里放一条「已经在日志里」的消息 */
function seed(runtime, { text, messageId, at, from = '20002', sender = '老王' }) {
  const event = runtime.decide({
    source: SOURCE.CHANNEL,
    kind: KIND.MESSAGE,
    scope: SCOPE.GROUP,
    from,
    text,
    at,
    messageId,
    payload: { groupId: '555', senderName: sender },
  }).event
  runtime.logEvent(event)
}

const item = (over = {}) => ({
  messageId: '',
  at: BASE - 30_000,
  from: '20003',
  sender: '小李',
  text: '掉线时说的',
  images: [],
  replyId: '',
  replySummary: '',
  forwardId: '',
  scope: 'group',
  groupId: '555',
  ...over,
})

await check('只补空档里的消息：已有的跳过，空档外的不要', async () => {
  const { runtime } = open()
  seed(runtime, { text: '已有的', messageId: 'm-old', at: BASE - 60_000 })
  const asked = []
  const channel = {
    getHistory: async (conversation) => {
      asked.push(conversation)
      return [
        item({ messageId: 'm-old', at: BASE - 60_000, text: '已有的' }),
        item({ messageId: 'm-new', at: BASE - 30_000 }),
        item({ messageId: 'm-late', at: BASE + 60_000, text: '连上之后才说的' }),
      ]
    },
  }
  const result = await backfillMissed({ runtime, channel, since: BASE - 60_000, until: BASE, now: BASE })
  assert.equal(result.ok, true)
  assert.equal(result.restored, 1, '只补一条新的')
  assert.equal(result.skipped, 1, '已有的按 messageId 跳过')
  assert.deepEqual(asked, ['group:555'])

  const rows = runtime.events.read({ limit: 20 }).rows
  const found = rows.find((row) => row.messageId === 'm-new')
  assert.ok(found, '新消息要进事件流')
  assert.equal(found.text, '掉线时说的')
  assert.equal(found.backfilled, true, '要能一眼看出是补回来的')
  assert.equal(found.conversation, 'group:555')
  assert.ok(!rows.some((row) => row.messageId === 'm-late'), '空档之后的消息交给正常链路，别在这里补')

  const audit = runtime.audit.read({ limit: 20 }).rows
  assert.ok(audit.some((row) => row.kind === 'channel_backfill'), '补了多少要留痕')
})

await check('补回的主人私聊交给 onRestored：不能只进日志不回复', async () => {
  const { runtime } = open()
  seed(runtime, { text: '旧私聊', messageId: 'p-old', at: BASE - 60_000, scope: 'private', from: OWNER, groupId: '' })
  const channel = {
    getHistory: async () => [
      item({ messageId: 'p-new', at: BASE - 30_000, scope: 'private', from: OWNER, sender: '主人', text: '在吗', groupId: '' }),
    ],
  }
  const delivered = []
  const result = await backfillMissed({
    runtime, channel, since: BASE - 60_000, until: BASE, now: BASE,
    onRestored: (event) => { delivered.push(event) },
  })
  assert.equal(result.restored, 1)
  assert.equal(delivered.length, 1, '主人私聊要交给上层回复')
  assert.equal(delivered[0].payload?.text, '在吗')
})

await check('空档太短不折腾：不算掉线，也不写审计', async () => {
  const { runtime } = open()
  seed(runtime, { text: '刚才', messageId: 'm1', at: BASE - 5_000 })
  let called = 0
  const channel = { getHistory: async () => { called += 1; return [] } }
  const result = await backfillMissed({ runtime, channel, since: BASE - 10_000, until: BASE, now: BASE })
  assert.equal(result.ok, true)
  assert.equal(result.restored, 0)
  assert.equal(result.reason, '空档太短')
  assert.equal(called, 0, '抖一下不该打一串接口')
  assert.ok(!runtime.audit.read({ limit: 20 }).rows.some((row) => row.kind === 'channel_backfill'))
})

await check('通道没有历史接口：如实说补不了，不假装成功', async () => {
  const { runtime } = open()
  const result = await backfillMissed({ runtime, channel: {}, since: BASE - 60_000, until: BASE, now: BASE })
  assert.equal(result.ok, false)
  assert.match(result.reason, /历史/)
})

await check('补回的记录不进重复闸门：turn 才认领得到要回复的那条', async () => {
  // 回归：backfill 先 logEvent({backfilled:true}) 再回调 turn.handle，
  // 而 claimMessage 首次调用会从 events.jsonl 回填。若回填把补回记录算「见过」，
  // turn 就把正要回复的那条当重复丢弃 —— 主人私聊因此装死。
  const { runtime } = open()
  const event = runtime.decide({
    source: SOURCE.CHANNEL, kind: KIND.MESSAGE, scope: SCOPE.PRIVATE,
    from: OWNER, text: '在吗', at: BASE - 30_000, messageId: 'm-restored',
  }).event
  runtime.logEvent(event, { backfilled: true })
  const normal = runtime.decide({
    source: SOURCE.CHANNEL, kind: KIND.MESSAGE, scope: SCOPE.GROUP,
    from: '20002', text: '普通消息', at: BASE - 20_000, messageId: 'm-normal',
    payload: { groupId: '555' },
  }).event
  runtime.logEvent(normal)
  assert.equal(runtime.claimMessage('m-restored'), true, '补回的这条要能被认领，不能一上来就是重复')
  assert.equal(runtime.claimMessage('m-normal'), false, '正常落盘的仍算见过，重复投递照旧拦住')
})

await check('两个宿主同时开着：同一条消息只能被一个进程认领', () => {
  // 线上 2026-11-23：两个 DSH 窗口同时跑，30 分钟内 149 条消息有 95 条
  // 同一个 messageId 被两个进程各处理一遍。接话概率 40% 因此变成 1-0.6²≈64%。
  // 内存去重跨不了进程，只能靠数据目录里的认领文件原子抢。
  const { dir, runtime } = open()
  // 两个 Runtime 模拟两台宿主：pid 必须不同，否则会被当成「本进程先认领过」。
  const second = new Runtime({ dir, now: () => BASE, pid: process.pid + 1 })
  assert.equal(runtime.claimMessage('m-shared'), true, '第一个宿主先认领')
  assert.equal(second.claimMessage('m-shared'), false, '第二个宿主必须看到第一个的认领')
  assert.equal(second.claimMessage('m-other'), true, '不同的消息互不影响')
  assert.equal(runtime.claimMessage('m-other'), false, '反过来也一样')
})

await check('补回先占坑再落盘：await 期间实时那条会被认作重复', async () => {
  // 老顺序是「落盘 → await onRestored → claim」。await 让出事件循环时，
  // 实时那条同 messageId 的投递抢进来，claim 还没占上 → 同一条入库两次
  // （线上 events 里成对出现：一条 backfilled、一条实时，id 相邻）。
  const { runtime } = open()
  // 得先有这条会话的历史，pickConversations 才挑得到它
  seed(runtime, { text: '掉线前的话', messageId: 'm-before', at: BASE - 90_000 })
  const channel = {
    getHistory: async () => [item({ messageId: 'm-race', at: BASE - 30_000, text: '掉线时说的' })],
  }
  let raced = null
  const result = await backfillMissed({
    runtime,
    channel,
    since: BASE - 60_000,
    until: BASE,
    now: BASE,
    onRestored: async (event) => {
      raced = runtime.claimMessage(String(event.payload?.messageId || ''))
    },
  })
  assert.equal(result.restored, 1)
  assert.equal(raced, false, '补回已经占了坑，实时那条必须被判重复，不能再入库一次')
})

for (const dir of dirs) rmSync(dir, { recursive: true, force: true })

console.log(`\n${failed.length ? '✗' : '✓'} 掉线补回用例：${passed} 项通过`)
if (failed.length) {
  for (const { name, error } of failed) console.log(`  ${name}: ${error.stack || error.message}`)
  process.exit(1)
}
