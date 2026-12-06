import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const { cleanReply, createHostRunner, maskForModel, resolveModel, sessionIdOf, workspaceOf } = await import('../app/index.mjs')

let passed = 0
async function check(name, fn) {
  try { await fn(); passed += 1 } catch (e) { console.error('✗ ' + name); throw e }
}

function fakeCtx(chunks, selection = { provider: 'deepseek', model: 'deepseek-chat' }) {
  const calls = []
  return {
    calls,
    ctx: {
      get(name) {
        if (name === 'llm') return { stream(options) { calls.push(options); return (async function* () { for (const c of chunks) yield c })() } }
        if (name === 'agentDefaultModel') return { currentSelection: () => selection }
        return null
      },
    },
  }
}

await check('模型：跟随当前选择并拼接文本/usage', async () => {
  const { ctx, calls } = fakeCtx([
    { type: 'text-delta', text: '你' },
    { type: 'text-delta', text: '好' },
    { type: 'usage', usage: { inputTokens: 12, outputTokens: 3 } },
    { type: 'finish', kind: 'stop' },
  ])
  const runner = await createHostRunner({ ctx })
  assert.equal(typeof runner, 'function')
  const result = await runner('在吗', { conversation: 'private:1' })
  assert.equal(result.text, '你好')
  assert.deepEqual(result.usage, { input: 12, output: 3 })
  assert.equal(calls[0].provider, 'deepseek')
  assert.equal(calls[0].model, 'deepseek-chat')
  assert.match(calls[0].system, /深蓝鲸/)
})

await check('模型：面板 provider/model 优先', async () => {
  const { ctx, calls } = fakeCtx([{ type: 'text-delta', text: 'ok' }, { type: 'finish', kind: 'stop' }])
  const runner = await createHostRunner({ ctx, config: { modelProvider: 'p', model: 'm' } })
  await runner('x')
  assert.equal(calls[0].provider, 'p')
  assert.equal(calls[0].model, 'm')
})

await check('送进模型的提示词里挡词被替换：原文一个字都不许进去', () => {
  assert.equal(maskForModel('iwara是什么'), '［已屏蔽］是什么')
  assert.equal(maskForModel('IWARA 是什么'), '［已屏蔽］ 是什么', '大小写不敏感')
  assert.equal(maskForModel('ｉｗａｒａ是什么'), '［已屏蔽］是什么', '全角形态也要挡')
  assert.equal(maskForModel('前面 iwara 后面'), '前面 ［已屏蔽］ 后面')
  assert.equal(maskForModel('别的词不受影响'), '别的词不受影响')
  assert.equal(maskForModel(''), '')
  // 词里的正则元字符要转义，否则一个「.」会把整段替换没
  assert.equal(maskForModel('a.b aXb', ['a.b']), '［已屏蔽］ aXb')
})

await check('模型：runner 出口统一遮挡，用户原文改了也进不去', async () => {
  const { ctx, calls } = fakeCtx([{ type: 'text-delta', text: '好' }, { type: 'finish', kind: 'stop' }])
  const runner = await createHostRunner({ ctx })
  await runner('引用里说：iwara 是什么')
  const sent = calls[0].messages[0].content[0].text
  assert.match(sent, /［已屏蔽］/)
  assert.doesNotMatch(sent, /iwara/i, '这一段是真正发给模型的，不能留原文')
})

await check('模型：没有 llm 服务返回 null，不炸插件', async () => {
  const runner = await createHostRunner({ ctx: { get: () => null } })
  assert.equal(runner, null)
})

await check('模型：finish error 变成可读错误', async () => {
  const { ctx } = fakeCtx([{ type: 'finish', kind: 'error', failure: { code: 'AUTH', message: 'key 不对' } }])
  const runner = await createHostRunner({ ctx })
  await assert.rejects(() => runner('x'), /key 不对/)
})

await check('reasoning/thinking 分片不进正文', async () => {
  const { ctx } = fakeCtx([
    { type: 'reasoning-delta', text: '分析不能发' },
    { type: 'text-delta', text: '好' },
    { type: 'finish', kind: 'stop' },
  ])
  const runner = await createHostRunner({ ctx })
  assert.equal((await runner('x')).text, '好')
})

function fakeCtxByCall(chunksPerCall, selection = { provider: 'deepseek', model: 'deepseek-chat' }) {
  let call = 0
  return {
    get(name) {
      if (name === 'llm') {
        return {
          stream(options) {
            const chunks = chunksPerCall[Math.min(call, chunksPerCall.length - 1)]
            call += 1
            return (async function* () { for (const c of chunks) yield c })()
          },
        }
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => selection }
      return null
    },
  }
}

await check('模型只输出思考、没有正文：重试一次，而不是直接报「没做成」', async () => {
  const ctx = fakeCtxByCall([
    [{ type: 'reasoning-delta', text: '我想了很久' }, { type: 'finish', kind: 'stop' }],
    [{ type: 'text-delta', text: '这次说正事' }, { type: 'finish', kind: 'stop' }],
  ])
  const runner = await createHostRunner({ ctx })
  const result = await runner('在吗')
  assert.equal(result.text, '这次说正事')
  assert.equal(result.retried, true)
  assert.match(result.reasoning, /我想了很久/)
})

await check('两次都只有思考：给一句人话兜底，不抛「模型没有返回文本」', async () => {
  const ctx = fakeCtxByCall([
    [{ type: 'reasoning-delta', text: '还在想' }, { type: 'finish', kind: 'max-tokens' }],
  ])
  const runner = await createHostRunner({ ctx })
  const result = await runner('在吗')
  assert.equal(result.degraded, true)
  assert.match(result.text, /刚才想太久了/)
  assert.doesNotMatch(result.text, /没做成/)
})

await check('括号思考不进入正文', () => {
  assert.equal(cleanReply('（想了想）\n（再说一句）你好呀'), '你好呀')
  assert.equal(cleanReply('（只剩思考）'), '')
})

await check('sessionId 稳定且区分会话', () => {
  assert.equal(sessionIdOf('a'), sessionIdOf('a'))
  assert.notEqual(sessionIdOf('a'), sessionIdOf('b'))
})

await check('工作区路径指向沙箱真的会建的那个目录（不是没人建的空路径）', async () => {
  const { Sandbox } = await import('../ability/index.mjs')
  const dir = mkdtempSync(path.join(tmpdir(), 'host-ws-'))
  const sandbox = new Sandbox({ dir, runtime: { dir, config: { sandbox: {} }, log: () => {} }, sourceRoot: '' })
  // 以前这里返回 <dir>/workspace，而全仓没有任何一行 mkdir 过它 ——
  // 于是「工作目录」永远是不存在的目录，读它只会得到「只能读工作目录里的文件」。
  assert.equal(workspaceOf(dir), sandbox.workspace, '两处说的工作区必须是同一个')
  assert.equal(existsSync(workspaceOf(dir)), true, '沙箱建好之后，这个路径必须真的在')
  rmSync(dir, { recursive: true, force: true })
})

console.log('✓ 模型直连用例全部通过：' + passed + ' 项')
