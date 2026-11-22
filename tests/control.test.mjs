/**
 * tests/control.test.mjs —— 主人的说话权指令判定。
 *
 * 这一件是被线上打出来的：19:41:06 主人 @ 它说「你闭嘴」，
 * 它 19:41:14 回了个「好」，然后在那个群里又接了四条 —— 到 19:47 才因为被退群停下。
 *
 * 根因不是模型不听话，是判定正则锚死在句首：「你闭嘴」「给我闭嘴」一个都没认出来，
 * 状态没变，模型只是顺着话头答应。所以这里专挑口语说法撞。
 */

import assert from 'node:assert/strict'
import { parseControl, parseMinutes, stripAddress } from '../decide/index.mjs'

let passed = 0
const failed = []
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed.push({ name, error })
    console.log(`  ✗ ${name}`)
  }
}

// ── 线上原句 ────────────────────────────────────────────────
check('线上原句「你闭嘴」必须认成静音指令', () => {
  const hit = parseControl('你闭嘴')
  assert.equal(hit?.kind, 'mute')
  assert.equal(hit.minutes, null, '没说时长，交给调用方按群/私聊决定默认')
})

check('@ 之后带昵称的写法也认', () => {
  assert.equal(parseControl('@深蓝鲸 你闭嘴')?.kind, 'mute')
  assert.equal(parseControl('深蓝鲸，你给我闭嘴')?.kind, 'mute')
})

// ── 口语前缀 ────────────────────────────────────────────────
check('客气话/催促词打头不掉队', () => {
  for (const line of ['你给我闭嘴', '能不能闭嘴', '赶紧闭嘴', '你先闭嘴', '麻烦你闭嘴', '快闭嘴吧', '你他妈闭嘴']) {
    assert.equal(parseControl(line)?.kind, 'mute', line)
  }
})

check('群里点名的说法', () => {
  assert.equal(parseControl('今天这群里闭嘴')?.kind, 'mute')
  assert.equal(parseControl('这个群安静点')?.kind, 'mute')
})

check('同义词都算', () => {
  for (const line of ['安静', '安静点', '消停会儿', '少说两句', '别说话了', '别吭声', '住口', '别刷屏', '不许说话']) {
    assert.equal(parseControl(line)?.kind, 'mute', line)
  }
})

check('含义相近就命中：不要求在句首（主人要求的口径）', () => {
  for (const line of [
    '闭嘴吧我错了',
    '你他妈闭嘴别说了',
    '行了你先安静一会儿',
    '能不能少说两句',
    '我忙着呢你别说话了',
    '你能不能别说话了，我这边在开会呢',
    '打住', '少废话', '再说话试试', '不用回了', '收声',
  ]) {
    assert.equal(parseControl(line)?.kind, 'mute', line)
  }
})

// ── 时长 ────────────────────────────────────────────────────
check('时长：阿拉伯数字、中文数字、半小时都认', () => {
  assert.equal(parseControl('闭嘴30分钟').minutes, 30)
  assert.equal(parseControl('闭嘴半小时').minutes, 30)
  assert.equal(parseControl('你给我闭嘴，一个小时').minutes, 60)
  assert.equal(parseControl('安静 15 分钟').minutes, 15)
  assert.equal(parseMinutes('两个小时'), 120)
  assert.equal(parseMinutes('闭嘴吧'), null)
})

// ── 恢复 ────────────────────────────────────────────────────
check('恢复说话：不会被「安静」两个字带偏', () => {
  for (const line of ['恢复说话', '解除静音', '不用安静了', '出来吧', '可以说话了', '你也可以说话了']) {
    assert.equal(parseControl(line)?.kind, 'unmute', line)
  }
})

// ── 不该认的 ────────────────────────────────────────────────
check('第三人称叙述不认（说的是别人，不是让机器人停）', () => {
  for (const line of ['他闭嘴了', '他让我闭嘴', '我让他闭嘴了', '他们刚才闭嘴了']) {
    assert.equal(parseControl(line), null, line)
  }
})

check('长句里夹带的「闭嘴」不认（那是在讲事，不是下令）', () => {
  assert.equal(parseControl('他让我闭嘴，你说这话过分吗'), null)
  assert.equal(parseControl('刚才那个人一直闭嘴不说话我也不知道咋回事'), null)
})

check('不相干的话不认', () => {
  for (const line of ['今晚吃啥', '这个群挺热闹', '安静的歌推荐一首', '']) {
    assert.equal(parseControl(line), null, line)
  }
})

// ── 退群 ────────────────────────────────────────────────────
check('退群：先问后确认，两步分开', () => {
  assert.deepEqual(parseControl('退群 300000002'), { kind: 'leave', groupId: '300000002' })
  assert.deepEqual(parseControl('确认退群300000002'), { kind: 'leave_confirm', groupId: '300000002' })
  assert.equal(parseControl('退出群聊'), null, '没给群号不能当成指令')
})

// ── 称呼剥离 ────────────────────────────────────────────────
check('stripAddress 只剥称呼，不动正文', () => {
  assert.equal(stripAddress('@深蓝鲸 你好'), '你好')
  assert.equal(stripAddress('深蓝，你在吗'), '你在吗')
  assert.equal(stripAddress('  '), '')
})

if (failed.length) {
  console.log(`  ✗ control：${failed.length} 项未通过`)
  for (const one of failed) console.error(one.error)
  process.exit(1)
}
console.log(`  ✓ control：${passed} 项通过`)
