/**
 * channel/onebot.mjs — OneBot 11（NapCat）通道。
 *
 * 这一层只做三件事，别的都不做：
 *   1. 连上去、断了重连；
 *   2. 把 OneBot 的事件**翻译**成内部 raw（格式转换，不含任何判断）；
 *   3. 把一句话发出去。
 *
 * 为什么翻译要单独成函数（toRaw）：格式错是最难查的一类问题 ——
 * 程序不报错，只是「他/她好像没听见」。抽成纯函数就能拿真实样例喂它，一眼看出字段对不对。
 *
 * 不发消息的判断（该不该回、回什么）全在 behavior / turn 里，这里不许有 if 业务逻辑。
 * 旧版把「群里要不要接话」写在通道层，导致换通道就等于换了一套行为，这个坑不重踩。
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, SCOPE, SOURCE } from '../facts/index.mjs'
import { writeJson } from '../base/core.mjs'
import { Dedupe } from '../decide/index.mjs'
import { activeEndpoint } from './backends.mjs'

/** 90 秒一个帧都没有，就当这条连接死了（NapCat 心跳 30 秒一次，留三倍余量） */
const STALE_MS = 90_000
/** 心跳 30 秒一次；超过 45 秒没帧就先把面板标成“没响应”，不等到 90 秒才承认。 */
const SOFT_STALE_MS = 45_000
/** 连上满 30 秒才算「稳了」；只有稳过的断开才允许把退避清零 */
const STABLE_MS = 30_000

/** CQ 码 → 段。NapCat 默认发数组，但字符串模式也常见，两种都得认 */
function parseCqString(text) {
  const segments = []
  const re = /\[CQ:([a-zA-Z_]+)((?:,[^\]]*)?)\]/g
  let last = 0
  let match
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) segments.push({ type: 'text', data: { text: text.slice(last, match.index) } })
    const data = {}
    for (const pair of (match[2] || '').replace(/^,/, '').split(',')) {
      if (!pair) continue
      const eq = pair.indexOf('=')
      if (eq > 0) data[pair.slice(0, eq)] = pair.slice(eq + 1)
    }
    segments.push({ type: match[1], data })
    last = re.lastIndex
  }
  if (last < text.length) segments.push({ type: 'text', data: { text: text.slice(last) } })
  return segments
}

/** 把消息体统一成段数组 */
function segmentsOf(message) {
  if (Array.isArray(message)) return message
  if (typeof message === 'string') return parseCqString(message)
  return []
}

/**
 * 转发节点里的每一段都要留下一句人话。
 *
 * 以前只认 text，其余一律变空串，再按「有没有正文」把整条节点过滤掉。
 * 于是纯图片、@、卡片、语音、嵌套转发的消息从时间线上整条消失，
 * 模型抬头只看见「共 N 条消息，跨 M 分钟」，就说「我这边只拿到条数和时间」。
 */
function segmentText(seg) {
  const type = String(seg?.type || '')
  const data = seg?.data || {}
  if (type === 'text') return String(data.text || '')
  if (type === 'at') return '@' + (String(data.qq) === 'all' ? '全体成员' : String(data.name || data.qq || '某人')) + ' '
  if (type === 'reply') return '[引用了一条消息]'
  if (type === 'image') return '[图片]'
  if (type === 'face' || type === 'mface' || type === 'emoji') return '[表情]'
  if (type === 'record' || type === 'voice') return '[语音]'
  if (type === 'video' || type === 'shortvideo') return '[视频]'
  if (type === 'file') return '[文件]'
  if (type === 'forward') return '[嵌套转发]'
  // 聊天记录卡片单独说清楚：写「卡片」两个字，模型会当成一张图或一条链接，
  // 完全想不到里面还压着几十条聊天记录。
  if (type === 'json' || type === 'xml' || type === 'markdown') {
    const card = multiMsgCard(seg)
    if (card) return card.total > 0 ? `[聊天记录卡片：共 ${card.total} 条]` : '[聊天记录卡片]'
    return '[卡片]'
  }
  if (type === 'location') return '[位置]'
  if (type === 'redbag' || type === 'hongbao') return '[红包]'
  if (type === 'poke') return '[戳一戳]'
  if (type === 'music' || type === 'share') return '[分享]'
  return type ? '[其他消息]' : ''
}

/**
 * 图片段 → 内部认的图片形状。
 *
 * file_id 和 path 必须带上：转发里的图 url 是带 rkey 的临时链接，几小时就废；
 * 过期之后只剩 file（QQ 的原始文件名），协议端根本不认这个名字，于是
 * 无论首屏还是 image_read 都会得到「这张图取不到」。拿 file_id 回去问协议端
 * 才取得到 —— 这也是转发里的图（尤其嵌套那层）最常见的卡点。
 */
function picOf(seg) {
  const data = seg?.data || {}
  return {
    file: String(data.file || ''),
    fileId: String(data.file_id || data.fileId || ''),
    path: String(data.path || ''),
    url: String(data.url || ''),
    summary: String(data.summary || ''),
  }
}

/** xml 实体折回字符：卡片标题里 `&amp;` `&#39;` 很常见，不折会让标题变成乱码 */
function decodeXmlText(text) {
  return String(text || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim()
}

/** 聊天记录卡片：`serviceID=35 action=viewMultiMsg`，正文是一段被折叠的转发 */
const MULTI_MSG_CARD = /action\s*=\s*["']viewMultiMsg["']/i

/**
 * 识别「聊天记录卡片」并把它读成人能看的形状。
 *
 * 转发里又套一段转发时，QQ 常给它发成**卡片**而不是 forward 段：
 * `<msg serviceID="35" action="viewMultiMsg" m_fileName="…" m_resid="…" tSum="67">`，
 * 里面只有标题预览和总条数。以前这里一律折成 `[卡片]`，模型于是以为
 * 「这段转发就 6 条、到末尾了」—— 实际里面有 67 条根本没读。
 *
 * 能不能展开取决于 `m_resid`（真正的 long-msg 资源号）：
 * 有就能再 `get_forward_msg` 一次；没有（很多第三方客户端只给 uuid）就
 * 只能把条数和预览交出去，如实说「正文取不到」，不能让模型编。
 */
function multiMsgCard(seg) {
  const type = String(seg?.type || '')
  if (type !== 'xml' && type !== 'json') return null
  const raw = String(seg?.data?.data || seg?.data?.xml || '')
  if (!raw || !MULTI_MSG_CARD.test(raw)) return null
  const attr = (name) => {
    const hit = raw.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i'))
    return hit ? decodeXmlText(hit[1]) : ''
  }
  const total = Number(attr('tSum')) || 0
  const resId = attr('m_resid')
  const fileName = attr('m_fileName')
  // 标题第一条是「群聊的聊天记录」这种抬头，不是内容，去掉
  const preview = [...raw.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/gi)]
    .map((one) => decodeXmlText(one[1]))
    .filter((one) => one && !/(的聊天记录|聊天记录)$/.test(one))
    .slice(0, 6)
  return {
    total,
    resId,
    fileName,
    preview,
    // 只有 res_id 才是能再查一次的句柄；uuid 拿去问协议端只会得到空载荷
    expandable: !!resId,
  }
}

/** 卡片读不回来时给模型看的那一行：条数 + 预览，够它判断值不值得再问 */
function cardText(card) {
  const head = card.total > 0 ? `[聊天记录卡片：共 ${card.total} 条` : '[聊天记录卡片'
  const preview = card.preview.length ? `，预览：${card.preview.join(' / ')}` : ''
  return `${head}${preview}；卡片正文协议端没给，取不到]`
}

/**
 * 转发总数挂在数组上（不可枚举）：调用方一直按数组用，加两个字段不破坏形状，
 * 但摘要层能据此说清「一共多少条、这次只取到多少」。
 */
function markForwardMeta(rows, total, truncated) {
  Object.defineProperty(rows, 'forwardTotal', { value: Number(total) || 0, enumerable: false })
  Object.defineProperty(rows, 'forwardTruncated', { value: truncated === true, enumerable: false })
  return rows
}

/**
 * 历史消息（get_*_msg_history 的返回项）→ 归一化形状。
 * 只解析，不判断该不该记：掉线补回由 backfill 决定。
 */
function historyItem(item, { scope, id, selfId } = {}) {
  if (!item || typeof item !== 'object') return null
  const from = String(item.user_id ?? item.sender?.user_id ?? '')
  if (selfId && from === selfId) return null
  const segments = segmentsOf(item.message ?? item.raw_message)
  const texts = []
  const images = []
  let replyId = ''
  let replySummary = ''
  let forwardId = ''
  for (const seg of segments) {
    const type = String(seg?.type || '')
    if (type === 'text') texts.push(String(seg?.data?.text || ''))
    else if (type === 'face') texts.push(`[face:${String(seg?.data?.id || '')}]`)
    else if (type === 'at') {
      const qq = String(seg?.data?.qq || '')
      if (qq) texts.push(qq === 'all' ? '@全体成员' : `@${qq}`)
    } else if (type === 'file') texts.push(`[文件:${String(seg?.data?.name || seg?.data?.file || '')}]`)
    else if (type === 'record') texts.push('[语音]')
    else if (type === 'image') {
      images.push(picOf(seg))
    } else if (type === 'reply') {
      replyId = String(seg?.data?.id ?? seg?.data?.message_id ?? '')
      replySummary = String(seg?.data?.content ?? seg?.data?.summary ?? '').trim().slice(0, 300)
    } else if (type === 'forward') {
      forwardId = String(seg?.data?.id ?? seg?.data?.resid ?? '')
    }
  }
  const at = Number(item.time) * 1000 || 0
  const text = texts.join('').trim()
  if (!at || (!text && !images.length && !replyId && !forwardId)) return null
  return {
    messageId: String(item.message_id ?? ''),
    at,
    from,
    sender: String(item.sender?.card || item.sender?.nickname || ''),
    text,
    images,
    replyId,
    replySummary,
    forwardId,
    scope: scope === 'group' ? SCOPE.GROUP : SCOPE.PRIVATE,
    groupId: scope === 'group' ? String(id || '') : '',
  }
}

/**
 * OneBot 事件 → 内部 raw。
 *
 * 返回 null 表示「这条不该进流程」（自己发的、不认识的类型），调用方直接丢。
 * 注意自己发的话必须丢：不丢的话，他/她会把自己的话当成别人说的，然后自己回自己。
 */
/**
 * 一条 request 到底是「加好友」还是「进群」，以及是不是「被拉进群」。
 *
 * 为什么不直接看 `sub_type`：
 *   request_type=friend → sub_type 是空的
 *   request_type=group  → sub_type=add（有人申请进群）或 invite（有人拉我进群）
 * 只看 sub_type 里有没有 "group" 这三个字母，会把 invite 判成好友 ——
 * 线上就这么把「老大拉我进群」说成了「有人申请加好友（QQ 200000001）」，
 * 主人回「同意加好友」时拿的是群请求的 flag，两边都批不动。
 *
 * @returns {{scope:'friend'|'group', invite:boolean, groupId:string, userId:string, flag:string, comment:string, subType:string}}
 */
export function requestKind(request = {}) {
  const requestType = String(request.requestType || request.request_type || '')
  const subType = String(request.subType || request.sub_type || '')
  const groupId = String(request.groupId ?? request.group_id ?? '')
  const isGroup = requestType === 'group'
    || groupId !== ''
    || /^(add|invite)$/.test(subType)
    || /^group/.test(subType)
  return {
    scope: isGroup ? 'group' : 'friend',
    invite: isGroup && subType === 'invite',
    groupId,
    userId: String(request.userId ?? request.user_id ?? ''),
    flag: String(request.flag || ''),
    comment: String(request.comment || ''),
    subType: isGroup ? (subType || 'add') : subType,
  }
}

export function toRaw(ev, options = {}) {
  if (!ev || typeof ev !== 'object') return null
  const selfId = String(options.selfId || '')
  const postType = String(ev.post_type || '')

  if (postType === 'meta_event') {
    if (String(ev.meta_event_type || '') !== 'heartbeat') return null
    return {
      source: SOURCE.CHANNEL,
      kind: KIND.HEARTBEAT,
      scope: SCOPE.PRIVATE,
      from: selfId,
      text: '',
      at: Number(ev.time) * 1000 || Date.now(),
      payload: { status: ev.status, online: ev.status?.online !== false },
    }
  }

  // 通知与请求：以前这里一刀切 `return null`，于是「有人加好友」「有人拉它进群」
  // 「有人戳它一下」这三件事**根本没进过系统** —— 面板、日志、记忆里都查不到，
  // 主人只能自己去 QQ 里发现。通道层的职责只是翻译，翻不翻得全，直接决定后面
  // 有没有这条数据可判；判不判由 behavior 决定（通知一律只记录，不产生行为）。
  if (postType === 'notice') {
    const noticeType = String(ev.notice_type || '')
    const subType = String(ev.sub_type || '')
    // 戳一戳在 OneBot v11 里是 notice_type=notify + sub_type=poke。
    // 只取 notice_type 会把 poke 冲成 notify，后面永远分不出来。
    const notice = noticeType === 'notify' && subType === 'poke'
      ? 'poke'
      : String(noticeType || subType || '')
    // 没有类型的通知是脏包，不是「未知事件」—— 放进去只会在事件流里堆无意义的行
    if (!notice) return null
    const targetId = ev.target_id === undefined ? '' : String(ev.target_id)
    return {
      source: SOURCE.CHANNEL,
      kind: KIND.NOTICE,
      scope: ev.group_id ? SCOPE.GROUP : SCOPE.PRIVATE,
      from: String(ev.user_id ?? ''),
      text: '',
      at: Number(ev.time) * 1000 || Date.now(),
      payload: {
        notice,
        subType,
        // 只回应「戳的是我」；空 target 按协议端没给目标处理（参考实现也放行）。
        pokeMe: notice === 'poke' && (!targetId || !selfId || targetId === selfId),
        groupId: ev.group_id === undefined ? null : ev.group_id,
        operatorId: ev.operator_id === undefined ? null : String(ev.operator_id),
        targetId: targetId || null,
      },
    }
  }

  if (postType === 'request') {
    // flag 是回执要用回的凭据。没有 flag 的请求批不了，但也不能整条丢掉 ——
    // 丢了就是「拉你进群，它一口咬定没收到」，主人只能自己去 QQ 里翻。
    // 留着（flag 为空），让上层至少能说一句「协议端没给凭据，去 QQ 手动点」。
    // 真的一条身份信息都没有的，才是脏包。
    if (!ev.flag && ev.user_id === undefined && ev.group_id === undefined) return null
    const subType = String(ev.sub_type || '')
    const requestType = String(ev.request_type || '')
    // 判「是好友还是群」不能只看 sub_type：
    //   好友申请  sub_type = ''        （没有值）
    //   申请进群  sub_type = 'add'
    //   被拉进群  sub_type = 'invite'  ← 这里以前被判成了好友
    // 于是「拉它进群」被当成「有人加它好友」，提示里写「同意加好友 <QQ>」，
    // 主人照着回，批的是 group 的 flag，两边都批不动。
    const isGroup = requestType === 'group'
      || /^(add|invite)$/.test(subType)
      || /^group/.test(subType)
      || ev.group_id !== undefined
    return {
      source: SOURCE.CHANNEL,
      kind: KIND.NOTICE,
      scope: isGroup ? SCOPE.GROUP : SCOPE.PRIVATE,
      from: String(ev.user_id ?? ''),
      text: '',
      at: Number(ev.time) * 1000 || Date.now(),
      payload: {
        // 一条 request 就是一个「等着人点头」的请求：flag 是回执时要带回去的凭据
        request: {
          flag: String(ev.flag ?? ''),
          // requestType 才是协议给出的权威分类，subType 只用来区分 add/invite
          requestType,
          subType,
          groupId: ev.group_id === undefined ? null : ev.group_id,
          userId: String(ev.user_id ?? ''),
          comment: String(ev.comment ?? ''),
        },
        groupId: ev.group_id === undefined ? null : ev.group_id,
      },
    }
  }

  if (postType !== 'message' && postType !== 'message_sent') return null

  const from = String(ev.user_id ?? ev.sender?.user_id ?? '')
  if (selfId && from === selfId) return null // 自己说的，丢掉

  const isGroup = String(ev.message_type || '') === 'group' || ev.group_id !== undefined
  const segments = segmentsOf(ev.message ?? ev.raw_message)
  const texts = []
  let atMe = false
  let atAll = false
  const atOthers = []
  // @ 段里带的显示名（有的协议端会给）：只有号码时，模型认不出被 @ 的人是谁。
  // 存成 QQ → 名字；拿不到名字的号不进这张表，上层会退回显示号码。
  const atNames = {}
  let hasImage = false
  let replyId = ''
  let replySummary = ''
  let forwardId = ''
  const voices = []
  const images = []
  const files = []

  for (const seg of segments) {
    const type = String(seg?.type || '')
    if (type === 'text') texts.push(String(seg?.data?.text ?? ''))
    else if (type === 'at') {
      const qq = String(seg?.data?.qq ?? '')
      const name = String(seg?.data?.name ?? '').trim()
      if (qq && qq !== 'all' && name) atNames[qq] = name.slice(0, 40)
      if (qq === 'all') atAll = true
      else if (selfId && qq === selfId) atMe = true
      // 这条消息 @ 了别人：即使还在 follow-up 窗口里，也不该接。
      else if (qq) atOthers.push(qq)
    } else if (type === 'image') {
      hasImage = true
      images.push(picOf(seg))
    } else if (type === 'reply') {
      replyId = String(seg?.data?.id ?? seg?.data?.message_id ?? '')
      // 有的协议端会把被引用内容的摘要塞在 reply 段里；有就先留着，
      // get_msg 取不到原文时它就是唯一的上下文（旧版就是靠这个兜底的）。
      replySummary = String(seg?.data?.content ?? seg?.data?.summary ?? '').trim().slice(0, 300)
    } else if (type === 'forward') {
      forwardId = String(seg?.data?.id ?? seg?.data?.resid ?? '')
      if (!replySummary) replySummary = String(seg?.data?.content ?? seg?.data?.summary ?? '').trim().slice(0, 300)
    } else if (type === 'face') {
      texts.push(`[face:${String(seg?.data?.id || '')}]`)
    } else if (type === 'record') {
      voices.push({ file: String(seg?.data?.file || ''), url: String(seg?.data?.url || '') })
    } else if (type === 'file') {
      // 群文件/私聊文件：文件名和大小先记下来，正文要不要读由 turn 决定
      files.push({
        file: String(seg?.data?.file || seg?.data?.file_id || ''),
        name: String(seg?.data?.name || seg?.data?.file_name || ''),
        size: Number(seg?.data?.file_size || seg?.data?.size) || 0,
        busid: Number(seg?.data?.busid) || 0,
      })
    }
  }

  const text = texts.join('').trim()
  const hasAt = atMe || atAll
  // 纯 @ 没有正文时，也要把这件事记下来（否则「被 @ 了却没内容」会被当成没发生）。
  // 只引用、只转发、只发文件/语音同样是「发生过的事」：旧版只看文字/图片/@，
  // 这类消息整条进不了日志，面板和上下文都查不到，引用也就永远补不回来。
  if (!text && !hasImage && !hasAt && !replyId && !replySummary && !forwardId && !files.length && !voices.length) return null

  return {
    source: SOURCE.CHANNEL,
    kind: hasImage && !text ? KIND.IMAGE : KIND.MESSAGE,
    scope: isGroup ? SCOPE.GROUP : SCOPE.PRIVATE,
    from,
    text,
    at: Number(ev.time) * 1000 || Date.now(),
    atMe,
    atAll,
    hasImage,
    messageId: ev.message_id,
    payload: {
      groupId: isGroup ? String(ev.group_id ?? '') : '',
      senderName: String(ev.sender?.card || ev.sender?.nickname || ''),
      atOthers,
      ...(Object.keys(atNames).length ? { atNames } : {}),
      images,
      replyId,
      replySummary,
      forwardId,
      voices,
      files,
      selfId,
    },
  }
}

/**
 * 通道本体。
 *
 * 状态机很小：offline → connecting → online → （断了）→ 退避重连。
 * 每次状态变化都告诉 runtime，面板才看得见「现在到底连上没有」。
 */
export class OneBotChannel {
  constructor(input = {}) {
    this.config = input.config || {}
    this.runtime = input.runtime || null
    this.log = typeof input.log === 'function' ? input.log : () => {}
    this.now = typeof input.now === 'function' ? input.now : () => Date.now()

    // 出口去重：同一句话短时间内不重复发。
    //
    // 账本**必须跟 runtime 共用同一个实例** ——
    // 各建各的就会出现这种破事：回合层在 runtime 的账本上记了「这条回过了」，
    // 通道层在自己的账本上查「内容是不是重复过」，两边各记一半，
    // 于是「同一条消息不回两遍」和「刚刚没说同样的话」互相看不见。
    // 真相只有一个账本。
    this.dedupe = input.dedupe || input.runtime?.dedupe || new Dedupe({ now: this.now })

    this.ws = null
    this.stopped = true
    this.connected = false
    this.retries = 0
    this.echoSeq = 0
    this.pending = new Map()
    // 掉线期间要发的东西先放这里，连上后按顺序补发。
    // 只收 send_*（发消息），查询类不排队 —— 掉线时查了也没有意义。
    // 有上限、有 TTL：断一晚上不能把早上的旧话在晚上一股脑倒出来。
    this.outbox = []
    this.outboxMax = 50
    // 生成一条回复可能要一两分钟，再叠加掉线重连；5 分钟太短，
    // 回复刚生成完就被判过期，用户看到的是「想完就没声了」。
    this.outboxTtlMs = 20 * 60_000
    this.outboxFlushing = false
    this.onRaw = null // 由 turn 设置：拿到 raw 之后干什么
    this.onReconnect = null // 由 index 设置：连上后补掉线期间漏掉的消息
    this.downAt = 0 // 这次掉线是从什么时候开始的（0 = 没掉过）
    this.lastReconnectAt = 0 // 上一次补回是什么时候（2 秒内抖出来的重复 open 不再补）
    this.retryTimer = null // 待触发的重连定时器；有它就说明退避还在跑，外部别插一脚
    this.everConnected = false
    this.lastError = ''
    // 连接健康度的三个时间戳。没有它们，就只能等 TCP 自己超时：
    // 网线掉了、Wi-Fi 换了、NapCat 假死，socket 都还「开着」，房间静悄悄但谁都不知道。
    this.openedAt = 0 // 这次连接是什么时候开的（用来判断「稳了没有」）
    this.lastFrameAt = 0 // 最近一次收到任何帧（心跳也算）
    this.lastInboundAt = 0 // 最近一次收到真正的消息（不含心跳）；面板用它说明“在线”不等于“收得到”
    this.livenessTimer = null
    this.closedCode = 0 // 上一次 close 的码，排查时唯一能看的线索
    // 群号 → 群名。OneBot 的群消息事件里没有群名，只能靠 get_group_list 问一次；
    // 面板是同步渲染的，所以这里做成「缓存 + 后台刷新」，并把结果落盘，
    // 这样刚启动、还没连上时也能把名字显示出来（而不是先给用户看一串数字）。
    this.groups = new Map()
    this.groupsAt = 0
    this.groupsFile = this.runtime?.dir ? path.join(String(this.runtime.dir), 'groups.json') : ''
    this.#loadGroups()
    // 建连接的方式做成可注入：生产用全局 WebSocket，测试塞一个假的。
    // 不开这个口子，通道层就只能「真的连一个 NapCat」才能测 —— 那等于不测。
    this.openSocket = typeof input.open === 'function' ? input.open : (url) => new WebSocket(url)
  }

  state() {
    if (!this.config.channel?.enabled) return 'off'
    // 主动停掉的要报 off，不能报 unknown —— unknown 的意思是「开着但还没消息」，
    // 用户看到它会把「我关了」误当成「还没连上」，然后再去点一次。
    if (this.stopped) return 'off'
    if (this.connected) {
      // socket 还开着不等于通道能用：NapCat 假死时 socket 不会 close，
      // 只是心跳停了。超过 45 秒没帧就报 stale，面板不能继续写“在线”。
      const silent = this.now() - (this.lastFrameAt || this.openedAt || this.now())
      return silent > SOFT_STALE_MS ? 'stale' : 'online'
    }
    return this.retries > 0 ? 'offline' : 'unknown'
  }

  #url() {
    // 地址与令牌由 backends 层按「当前选了哪个后端」给出：
    // NapCat 与 SnowLuma 各存一份令牌，换模式时只需改选择器，不用去复制令牌。
    // 某个后端没填时会回落到 channel.wsUrl / channel.token（老配置照常能用）。
    const { wsUrl, token } = activeEndpoint(this.config)
    const raw = String(wsUrl || '')
    if (!raw) return null
    try {
      const url = new URL(raw)
      if (token) url.searchParams.set('access_token', token)
      return url
    } catch {
      return null
    }
  }

  start() {
    if (this.stopped === false) {
      this.#ensureLiveness()
      return { ok: true, state: this.state() }
    }
    this.stopped = false
    // 手动开一次才说「正在连」：这是用户动作，写一行状态是对的。
    // 自动重连不走这里 —— 否则会变成每次退避都刷两条状态。
    this.#mark('unknown')
    this.#ensureLiveness()
    return this.#connect()
  }

  stop() {
    this.stopped = true
    this.connected = false
    this.downAt = 0
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    if (this.livenessTimer) clearInterval(this.livenessTimer)
    this.livenessTimer = null
    try {
      this.ws?.close()
    } catch {
      // 关不掉就算了，进程退出时自然会断
    }
    this.ws = null
    // 挂起的发送必须当场结清：以前只 clearTimeout + clear，不发 reject，
    // 等这些 Promise 的回合会永远挂着（配置改地址触发 stop/start 时最明显）。
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      try { entry.reject(new Error('通道已停止，这条没发出去')) } catch {}
    }
    this.pending.clear()
    this.outbox = []
    this.#mark('off')
    return { ok: true }
  }

  #mark(state) {
    try {
      this.runtime?.markChannel?.(state)
    } catch {
      // 状态报不上去不该影响收发
    }
  }

  /**
   * 发送失败留痕。
   *
   * 面板上那条红字一闪就没了，事后要回答「什么时候开始发不出去的、是所有群还是某一个群、
   * 报的是哪个码」就只能靠审计。这一笔不写，等于每次都要用户复现一遍。
   */
  #noteSendFailure(action, target, error) {
    try {
      const raw = String((error && error.message) || error || '').replace(/\s+/g, ' ').trim()
      const code = (raw.match(/"result"\s*:\s*(-?\d+)/) || [])[1] || ''
      this.runtime?.log?.('send_failed', {
        action: String(action || ''),
        target: String(target || ''),
        code,
        // 原文只留前 200 字：够定位就行，别把一大段堆进审计
        raw: raw.slice(0, 200),
      })
    } catch {
      // 记不上账不能连带把发送失败的返回也弄丢
    }
  }

  /**
   * 这条连接多久没说话就当它死了。
   *
   * NapCat 每 30 秒推一次心跳；90 秒一个帧都没收到，说明这条 TCP 已经不可用 ——
   * 换网、掉线、协议端假死都长这样：socket 不 close，只是永远不再来消息。
   * 以前只能等 TCP 自己超时，快则几分钟，慢则永不，
   * 面板上就一直显示「在线」，而所有发送都超时。
   */
  #ensureLiveness() {
    if (this.livenessTimer || this.stopped) return
    this.livenessTimer = setInterval(() => this.#checkLiveness(), 15_000)
    this.livenessTimer.unref?.()
  }

  /**
   * 体检一次（公开给看门狗与用例用）：
   * 静默超时就断开重连；没连上又没有待重连定时器，就补一脚。
   * @returns {{state:string, silentMs:number, action:'ok'|'dropped'|'reconnecting'}}
   */
  checkHealth() {
    const before = this.connected
    this.#checkLiveness()
    const silentMs = this.connected ? Math.max(0, this.now() - (this.lastFrameAt || this.openedAt || this.now())) : 0
    return {
      state: this.state(),
      silentMs,
      action: before && !this.connected ? 'dropped' : this.retryTimer ? 'reconnecting' : 'ok',
    }
  }

  #checkLiveness() {
    if (this.stopped) return
    const now = this.now()
    if (this.connected) {
      const last = this.lastFrameAt || this.openedAt || now
      if (now - last > STALE_MS) {
        this.lastError = '连接静默 ' + Math.round((now - last) / 1000) + ' 秒，判定已断'
        this.log('[channel] ' + this.lastError + '，主动断开重连')
        this.#dropSocket()
        return
      }
    }
    // 没连上、也没有待重连的定时器 —— 这才是「真卡住」，补一脚
    if (!this.connected && !this.retryTimer) this.#connect()
  }

  /** 主动扔掉当前 socket：先摘掉引用，迟到的事件就不会再被当真 */
  #dropSocket() {
    const ws = this.ws
    this.ws = null
    this.connected = false
    try {
      ws?.close()
    } catch {}
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error('连接已断开'))
    }
    this.pending.clear()
    if (this.stopped) return
    this.#mark('offline')
    this.#scheduleReconnect()
  }

  #connect() {
    const url = this.#url()
    if (!url) {
      this.lastError = '通道地址没填，或者不是合法的 ws:// 地址'
      this.#mark('offline')
      return { ok: false, error: this.lastError }
    }

    // 已经有一条在连（0）或在用（1）就别再造一条。
    // 旧 socket 迟到的 close 会把状态打成 offline 并触发重连，
    // 于是越连越多 —— 面板上看起来就是「一会儿在线一会儿掉线」。
    const state = this.ws?.readyState
    if (state === 0 || state === 1) return { ok: true, state: this.state() }

    // 这里不再每次尝试都报「还没连上」。
    // 报一次 unknown 就会在状态机上留下一对 unknown → offline，
    // 退避重连一天下来写两万多行通道状态（实测 22377/23953 行），把审计页淹掉，
    // 面板上也会把「掉线」闪成「还没连上」。重连期间保持 offline 才是事实；
    // 用户手动 start() 时由 start() 自己报一次 unknown。
    let ws
    try {
      ws = this.openSocket(url)
    } catch (error) {
      this.lastError = String(error?.message || error)
      this.#scheduleReconnect()
      return { ok: false, error: this.lastError }
    }
    this.ws = ws
    /** 只认当前这条 socket 的事件：旧 socket 迟到的 open/close 一律不当真 */
    const mine = () => this.ws === ws

    ws.addEventListener('open', () => {
      if (!mine()) return
      const since = this.downAt
      const first = !this.everConnected
      this.connected = true
      this.lastError = ''
      this.everConnected = true
      this.downAt = 0
      this.openedAt = this.now()
      this.lastFrameAt = this.openedAt
      this.closedCode = 0
      this.#mark('online')
      // 日志里报的是**实际连的地址**，不是配置里那份：换后端之后两者会不一样，
      // 报错了却写着旧地址，排查时会一直往错的方向找。
      this.log('[channel] 已连上 ' + activeEndpoint(this.config).wsUrl)
      // 先补发掉线期间排队的消息，再补历史：顺序反了的话，用户会先看到
      // 补回来的旧上下文，再看到迟到的那句回复。
      void this.flushOutbox()
      // 同一段空档只补一次：协议端刚起来、或者本机同时开了两份 NapCat 时，
      // open 会在两三秒里连抖好几下，每一下都去挨个会话拉历史（实测 1.3 秒补了 11 次）。
      // 补回是「补事实」，重复补既没用又白打一串接口。
      const at = this.now()
      if (this.lastReconnectAt && at - this.lastReconnectAt < 5000) return
      this.lastReconnectAt = at
      // 掉线期间的消息不会自己回来：连上后让上层按 since ~ now 去补。
      // 第一次连上也通知一次（since = 0），上层用「最后一条事件的时间」兜底。
      try {
        const result = this.onReconnect?.({ since, until: at, first, ms: since ? Math.max(0, at - since) : 0 })
        if (result && typeof result.catch === 'function') result.catch(() => {})
      } catch {
        // 补回失败不该影响收发
      }
    })

    ws.addEventListener('message', (frame) => {
      if (!mine()) return
      // 任何一帧都算「这条连接还活着」—— 心跳、事件、echo 回执都算
      this.lastFrameAt = this.now()
      let payload
      try {
        payload = JSON.parse(typeof frame.data === 'string' ? frame.data : String(frame.data))
      } catch {
        return // 半个包、脏包直接丢，不能让一行坏数据打断循环
      }
      this.#handle(payload)
    })

    ws.addEventListener('error', () => {
      if (!mine()) return
      // 具体原因在 close 里给，这里只记一笔，避免重复刷屏
      this.lastError = '连接出错'
    })

    ws.addEventListener('close', (event) => {
      // 旧 socket 的迟到事件：不许改状态、不许触发重连
      if (!mine()) return
      const wasOnline = this.connected
      const code = Number(event?.code) || 0
      const reason = String(event?.reason || '').slice(0, 80)
      this.closedCode = code
      this.ws = null
      // 稳过 30 秒才算「真的连上过」。连上就断的抖动不清零退避 ——
      // 否则退避永远压在 1 秒，变成高频重连，对协议端和自己都是负担。
      const stable = this.openedAt > 0 && this.now() - this.openedAt >= STABLE_MS
      if (wasOnline && !this.stopped) this.downAt = this.now()
      this.connected = false
      if (this.stopped) return
      if (stable) this.retries = 0
      this.#mark('offline')
      if (wasOnline || code) {
        this.log('[channel] 连接断了（code ' + code + (reason ? '：' + reason : '') + '），准备重连')
      }
      this.#scheduleReconnect()
    })

    return { ok: true, state: this.state() }
  }

  /**
   * 退避重连：1s、2s、4s…最多 60s，带一点随机抖动。
   * 不做「立刻重连」——NapCat 刚崩的时候，立刻重连会把日志刷满、也拖慢它恢复。
   * 抖动是为了别在两份实例/两个进程同时掉线时踩同一个节拍。
   */
  #scheduleReconnect() {
    if (this.stopped) return
    this.retries += 1
    const base = Math.min(60_000, 1000 * 2 ** Math.min(6, this.retries - 1))
    const wait = Math.round(base * (0.85 + Math.random() * 0.3))
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (!this.stopped) this.#connect()
    }, wait)
    this.retryTimer.unref?.()
  }

  /**
   * 看门狗用的一脚：确认「还在重连」这件事没停，而不是把它打断重来。
   *
   * 以前看门狗是 `stop(); start()` —— 每分钟强行断一次，退避永远清零，
   * 而且每次断连都要写 off / unknown / offline 三条状态（实测一天四千多条审计）。
   * 通道自己本来就在按 1→30 秒退避重连，外部只需要在**没有待重连定时器**时补一脚。
   *
   * @returns {{ok:boolean, action:'idle'|'connecting'|'waiting'|'stopped'}}
   */
  ensureRetrying() {
    if (this.stopped) return { ok: false, action: 'stopped' }
    if (this.connected) return { ok: true, action: 'idle' }
    if (this.retryTimer) return { ok: true, action: 'waiting' }
    this.#connect()
    return { ok: true, action: 'connecting' }
  }

  #handle(payload) {
    // 先处理「谁在等这个响应」
    if (payload && payload.echo && this.pending.has(String(payload.echo))) {
      const entry = this.pending.get(String(payload.echo))
      this.pending.delete(String(payload.echo))
      clearTimeout(entry.timer)
      if (payload.status === 'ok' || payload.retcode === 0) entry.resolve(payload.data)
      else entry.reject(new Error(String(payload.wording || payload.message || 'OneBot 返回失败')))
      return
    }

    // 心跳里带 self_id，顺手记下来：配置里没填也能工作
    if (payload?.post_type === 'meta_event' && payload.self_id) {
      this.selfId = String(payload.self_id)
    }

    if (String(payload?.post_type || '') === 'message') {
      if (!this.seenMessages) this.seenMessages = new Map()
      const fingerprint = [
        payload.message_type, payload.group_id || '', payload.user_id || '',
        payload.time || '', payload.raw_message || JSON.stringify(payload.message || ''),
      ].join('|')
      const lastAt = this.seenMessages.get(fingerprint) || 0
      const now = Date.now()
      if (now - lastAt < 15_000) return
      this.seenMessages.set(fingerprint, now)
      while (this.seenMessages.size > 300) this.seenMessages.delete(this.seenMessages.keys().next().value)
    }

    const raw = toRaw(payload, { selfId: String(this.config.channel?.selfId || '') || this.selfId || '' })
    if (!raw) return
    // 心跳不进事件链。它的价值在收到帧那一刻就兑现了：
    //   · ws message 回调里 lastFrameAt = now → state() 的 45 秒在线判据
    //   · 上面 self_id 兜底也照旧记
    // 再往下走 raw → onRaw → turn → events.jsonl 没有任何读取方：
    // 实测 11364 行事件里 7883 行心跳（69%、3MB）全是白写。
    // 在这里丢：不构造下游事件、不落盘，在线判据分毫不动。
    if (raw.kind === KIND.HEARTBEAT) return
    if (raw.kind === 'message' || raw.kind === 'image') this.lastInboundAt = this.now()
    // 语音一进来就让 QQ 原生接口先转：PTT 在 NTQQ 缓存里越新越稳。
    // 这一步不等结果，turn 的合并窗口结束前通常已经回来了。
    //
    // SnowLuma 例外：它的 pttTrans 对 AMR 语音实测回 errCode=9 / 等通道回应超时，
    // 每次都白等几秒再走本地 SenseVoice（2026-11-23 日志 2/2）。这条路径直接跳过，
    // 少一个挂起的请求，也少一条 voice_native_failed 噪音。
    const nativeVoice = String(this.config.channel?.backend || '').toLowerCase() !== 'snowluma'
    if (nativeVoice && raw.payload?.voices?.length && raw.messageId) {
      void this.getVoiceText(raw.messageId).then((heard) => {
        if (heard.ok && heard.text) raw.payload.voiceText = heard.text
      }).catch(() => {})
    }
    try {
      this.onRaw?.(raw)
    } catch (error) {
      this.lastError = String(error?.message || error)
      this.log('[channel] 处理事件出错：' + this.lastError)
    }
  }

  /** 掉线期间只排队「发消息」，查询与输入状态一律不排 */
  #canQueue(action) {
    return !this.stopped && /^send_/.test(String(action || ''))
  }

  #enqueue(action, params) {
    const now = this.now()
    // 先丢掉过期的；断太久之后旧话没有补发意义
    this.outbox = this.outbox.filter((item) => {
      if (now - item.at <= this.outboxTtlMs) return true
      this.runtime?.log?.('outbox_expired', { action: item.action, ageMs: now - item.at })
      return false
    })
    if (this.outbox.length >= this.outboxMax) {
      const dropped = this.outbox.shift()
      this.runtime?.log?.('outbox_overflow', { action: String(action || ''), dropped: dropped?.action, max: this.outboxMax })
    }
    this.runtime?.log?.('outbox_queued', { action: String(action || ''), pending: this.outbox.length + 1 })
    this.outbox.push({ action, params, at: now })
    // 不把调用方挂在队列上：掉线时发一句话，不该让整轮等到重连再说。
    // 真正补发在 open 之后，由 flushOutbox 负责。
    return Promise.resolve({ queued: true, action: String(action || '') })
  }

  /**
   * 连上之后按顺序补发。公开是为了用例能精确等它跑完；生产由 open 事件触发。
   * 发不出去就把它放回队首，等下一次重连，不在这里死循环。
   */
  async flushOutbox() {
    if (this.outboxFlushing) return
    this.outboxFlushing = true
    try {
      while (this.connected && this.outbox.length) {
        const item = this.outbox[0]
        if (this.now() - item.at > this.outboxTtlMs) {
          this.outbox.shift()
          this.runtime?.log?.('outbox_expired', { action: item.action, ageMs: this.now() - item.at })
          continue
        }
        try {
          await this.sendRaw(item.action, item.params)
          this.outbox.shift()
          this.runtime?.log?.('outbox_flushed', { action: item.action, pending: this.outbox.length })
        } catch (error) {
          // 连接又断了：保留这一条，下一次 open 再试；不要把后面的顺序打乱
          this.runtime?.log?.('outbox_flush_failed', { action: item.action, error: String(error?.message || error).slice(0, 120) })
          break
        }
      }
    } finally {
      this.outboxFlushing = false
    }
  }

  /** 发一个 OneBot 动作，带超时。返回值是 data，失败抛错 */
  sendRaw(action, params = {}, timeoutMs = 8000) {
    if (!this.connected || !this.ws) {
      if (this.#canQueue(action)) return this.#enqueue(action, params)
      return Promise.reject(new Error('还没连上通道'))
    }
    // connected 只是「我们认为连着」；socket 自己可能已经在 CLOSING/CLOSED 了。
    // 不查这一下，消息会安静地写进一个死 socket，然后等 8 秒超时 —— 用户看到的是「卡住了」。
    const ready = this.ws.readyState
    if (ready !== undefined && ready !== 1) {
      if (this.#canQueue(action)) return this.#enqueue(action, params)
      return Promise.reject(new Error('通道正在断开，这条没发出去'))
    }
    this.echoSeq += 1
    const echo = `e${this.echoSeq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo)
        reject(new Error('等通道回应超时'))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(echo, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ action, params, echo }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(echo)
        reject(error)
      }
    })
  }

  /** 机器人当前加入的群；拿不到就返回空数组（调用方不要因此拒绝发送） */
  async groupList() {
    try {
      const data = await this.sendRaw('get_group_list', {}, 8000)
      const list = Array.isArray(data) ? data : []
      if (list.length) this.#rememberGroups(list)
      return list
    } catch {
      return []
    }
  }

  /**
   * 刷新群名缓存。面板要显示群名，但 get_group_list 是异步的，
   * 所以「谁在联网时顺手刷一次」由上层决定（连上、定时、打开群列表）。
   * @param {{force?: boolean, maxAgeMs?: number}} [options]
   */
  async refreshGroups(options = {}) {
    const maxAge = Math.max(60_000, Number(options.maxAgeMs) || 30 * 60_000)
    if (!options.force && this.groupsAt && Date.now() - this.groupsAt < maxAge) {
      return { ok: true, cached: true, count: this.groups.size }
    }
    if (this.state() !== 'online') return { ok: false, error: '通道不在线，问不到群列表', count: this.groups.size }
    const list = await this.groupList()
    if (!list.length) return { ok: false, error: '协议端没给出群列表', count: this.groups.size }
    return { ok: true, count: this.groups.size }
  }

  /** 同步取群名：面板每帧都要用，不能等网络 */
  groupNameOf(groupId) {
    const id = String(groupId || '').replace(/\D/g, '')
    if (!id) return ''
    const hit = this.groups.get(id)
    return hit ? String(hit.name || '') : ''
  }

  #rememberGroups(list) {
    const at = this.now()
    let changed = false
    for (const item of list) {
      const id = String(item?.group_id ?? item?.groupId ?? '').replace(/\D/g, '')
      if (!id) continue
      const name = String(item?.group_name ?? item?.groupName ?? '').trim()
      const prev = this.groups.get(id)
      if (!prev || (name && prev.name !== name)) {
        this.groups.set(id, { id, name: name || (prev ? prev.name : ''), at })
        changed = true
      }
    }
    this.groupsAt = at
    if (changed) this.#saveGroups()
  }

  #loadGroups() {
    if (!this.groupsFile || !existsSync(this.groupsFile)) return
    try {
      const raw = JSON.parse(readFileSync(this.groupsFile, 'utf8'))
      const rows = raw && typeof raw.groups === 'object' ? raw.groups : {}
      for (const [id, value] of Object.entries(rows)) {
        const key = String(id).replace(/\D/g, '')
        if (!key) continue
        this.groups.set(key, { id: key, name: String(value?.name || ''), at: Number(value?.at) || 0 })
      }
      this.groupsAt = Number(raw.at) || 0
    } catch {
      // 缓存坏了就当没有：下次连上会重新问一遍，不影响收发
    }
  }

  #saveGroups() {
    if (!this.groupsFile) return
    try {
      const groups = {}
      for (const [id, value] of this.groups) groups[id] = { name: value.name, at: value.at }
      writeJson(this.groupsFile, { at: this.groupsAt, groups })
    } catch {
      // 写不进去只影响「下次启动时的显示」，不值得让调用方失败
    }
  }

  /**
   * get_msg 取不到时，从该会话最近历史里按 message_id 找。
   * NapCat 对很旧的图片/转发经常让 get_msg 超时，但群历史里还在；
   * 没有这层兜底，引用里的图就会被当成“文字本身”，模型只能回“图没跟过来”。
   */
  async #messageFromHistory(id, conversation) {
    const conv = String(conversation || '')
    if (!conv) return null
    try {
      // 先按目标 message_seq 精确翻到那条附近（旧图也能拿到）；
      // 协议端不认 seq 时，再退回最近 100 条。
      const pages = [
        await this.getHistory(conv, { count: 5, messageSeq: id }),
        await this.getHistory(conv, { count: 100 }),
      ]
      for (const items of pages) {
        const hit = (Array.isArray(items) ? items : []).find((item) => String(item?.messageId || '') === String(id))
        if (!hit) continue
        return {
          ok: true,
          text: String(hit.text || ''),
          sender: String(hit.sender || ''),
          images: Array.isArray(hit.images) ? hit.images : [],
          forwardId: String(hit.forwardId || ''),
          source: 'history',
        }
      }
      return null
    } catch {
      return null
    }
  }

  /** 取一条被引用的消息正文；失败返回 ok:false，不让引用拖垮整轮 */
  async getMessage(id, options = {}) {
    try {
      // 各协议端对 message_id 的类型要求不同：先按字符串，再按数字，别一次失败就放弃
      let data
      try {
        data = await this.sendRaw('get_msg', { message_id: String(id) }, 4000)
      } catch {
        // 旧图片/转发经常让 get_msg 一直不回；先从本会话历史里捞，
        // 别在这里干等两遍 8 秒，把引用回复拖成“掉线”。
        const fromHistory = await this.#messageFromHistory(id, options.conversation)
        if (fromHistory) return fromHistory
        data = await this.sendRaw('get_msg', { message_id: Number(id) || id }, 4000)
      }
      // get_msg 各协议端/配置下 message 可能是数组，也可能是 CQ 码字符串；
      // 只认数组会让「引用」静默变空（旧版就踩过这个坑）。
      const segments = segmentsOf(data?.message ?? data?.raw_message)
      const text = segments.map((seg) => {
        const type = String(seg?.type || '')
        if (type === 'text') return String(seg?.data?.text || '')
        if (type === 'face') return `[face:${String(seg?.data?.id || '')}]`
        if (type === 'at') {
          const qq = String(seg?.data?.qq || '')
          return qq ? (qq === 'all' ? '@全体成员' : `@${qq}`) : ''
        }
        if (type === 'file') return `[文件:${String(seg?.data?.name || seg?.data?.file || '')}]`
        if (type === 'record') return '[语音]'
        return ''
      }).join('').trim()
      const images = segments
        .filter((seg) => seg?.type === 'image')
        // 这里曾经另写一套 {file, url, summary} 的映射，把 file_id 和 path 丢了。
        // 后果很具体：get_msg 给的 url 常是带 rkey 的临时链接，几小时就废，
        // 废了之后 imageBuffer 只剩 QQ 的原始文件名，协议端不认 → 「这张图取不到」。
        // 统一走 picOf，和普通消息、历史消息、转发节点同一个口径。
        .map(picOf)
      const forward = segments.find((seg) => seg?.type === 'forward')
      if (!text && !images.length && !forward) {
        const fromHistory = await this.#messageFromHistory(id, options.conversation)
        if (fromHistory) return fromHistory
      }
      return {
        ok: true,
        text,
        sender: String(data?.sender?.card || data?.sender?.nickname || ''),
        images,
        forwardId: String(forward?.data?.id || forward?.data?.resid || ''),
      }
    } catch (error) {
      const fromHistory = await this.#messageFromHistory(id, options.conversation)
      if (fromHistory) return fromHistory
      return { ok: false, text: '', sender: '', images: [], forwardId: '', error: String(error?.message || error) }
    }
  }

  /**
   * 拉一段历史消息（掉线补回用）。
   * 只做归一化：谁、什么时候、说了什么、带了什么图。该不该记、去不去重由调用方决定。
   * @param {string} conversation 'group:123' / 'private:456'
   * @param {{count?:number}} [options]
   */
  async getHistory(conversation, options = {}) {
    const [scope, id] = String(conversation || '').split(':')
    if (!id || (scope !== 'group' && scope !== 'private')) return []
    const count = Math.max(1, Math.min(100, Number(options.count) || 30))
    // message_seq 用于“定位到某条旧消息附近”。引用两三天前的图时，
    // 它早就不在最近 100 条里；带上目标 seq 才能让 NapCat 从那里翻。
    const seq = options.messageSeq === undefined || options.messageSeq === null
      ? undefined
      : Number(options.messageSeq) || String(options.messageSeq)
    const items = []
    try {
      if (scope === 'group') {
        const params = { group_id: Number(id) || id, count }
        if (seq !== undefined) params.message_seq = seq
        const data = await this.sendRaw('get_group_msg_history', params, 10000)
        items.push(...(Array.isArray(data) ? data : data?.messages || data?.message || []))
      } else {
        // NapCat 用 get_friend_msg_history；别的实现可能叫 get_private_msg_history
        let data = null
        for (const action of ['get_friend_msg_history', 'get_private_msg_history']) {
          try {
            const params = { user_id: Number(id) || id, count }
            if (seq !== undefined) params.message_seq = seq
            data = await this.sendRaw(action, params, 10000)
            break
          } catch {}
        }
        items.push(...(Array.isArray(data) ? data : data?.messages || data?.message || []))
      }
    } catch {
      return []
    }
    const selfId = String(this.selfId || this.config.channel?.selfId || '')
    return items
      .map((item) => historyItem(item, { scope, id, selfId }))
      .filter(Boolean)
      .sort((a, b) => a.at - b.at)
  }

  /**
   * 展开合并转发。
   *
   * depth 是「还要往下钻几层嵌套转发」：
   *   0 = 只读外层（默认；调试面板和用例按这个口径）
   *   2 = 外层 + 它里面套的那层 + 再里面那层 —— 「转发里的转发」至少要 2 才读得到。
   *
   * 线上踩过的坑：主调用只传 1，于是「转发里的转发」永远只剩
   * `↳ [嵌套转发]` 一行占位，模型据此回「里面没写」。这是两层结构的死穴，
   * 不是模型不肯读。
   *
   * 另外三条硬规矩：
   *   · 子内容插在**父节点后面**，不是追加到末尾。转发节点常常没有时间戳，
   *     摘要层会退回原顺序，追加末尾等于把内层内容搬到整段时间线之外。
   *   · 钻过的 id 记进 seen：A 转 B、B 转 A 不会来回打转；left 是本次请求预算。
   *   · 读不到就留一行说明，绝不静默 —— 空的占位会被当成「那里什么都没有」。
   */
  async getForward(id, limit = 8, depth = 0, state = null) {
    const empty = markForwardMeta([], 0, false)
    const note = (rows, text) => {
      Object.defineProperty(rows, 'forwardNote', { value: String(text || ''), enumerable: false })
      return rows
    }
    const key = String(id || '')
    if (!key) return note(empty, '没有转发 id')
    // 一次展开最多打多少次协议端：一段转发里挂几十段转发时，不能把接口打爆
    const book = state || { seen: new Set(), left: 24 }
    if (book.seen.has(key)) return note(markForwardMeta([], 0, false), '就是上面同一段，没有重复展开')
    if (book.left <= 0) return note(markForwardMeta([], 0, false), '一次最多展开 24 段嵌套，这段没再看')
    book.seen.add(key)
    book.left -= 1
    try {
      const data = await this.sendRaw('get_forward_msg', { id: key }, 10000)
      const nodes = Array.isArray(data?.messages) ? data.messages : Array.isArray(data?.message) ? data.message : []
      const max = Math.max(1, Math.min(200, Number(limit) || 8))
      // 协议端给的总条数。超过 200 时不能只报「共 200 条」——那是在骗人，
      // 用户会以为整段转发就这些，模型也不会想到还有没读到的部分。
      const total = nodes.length
      // forwardId 之外还要留住 segment 本体：有的实现不给 id，直接把内容塞在里面
      const inlineOf = new Map()
      const rows = nodes.slice(0, max).map((node) => {
        const sender = String(node?.sender?.card || node?.sender?.nickname || node?.nickname || '')
        const raw = node?.content ?? node?.message
        const segments = segmentsOf(raw)
        const text = segments.map((seg) => segmentText(seg)).join('').trim()
        const imageItems = segments.filter((seg) => seg?.type === 'image').map(picOf)
        const images = imageItems.length
        const forward = segments.find((seg) => seg?.type === 'forward')
        // 「聊天记录卡片」也是一种嵌套转发，只是换了个壳。有 res_id 就按转发继续钻；
        // 只有 uuid 的话协议端取不回来（实测 SSP 回空载荷），那就把条数和预览交出去。
        const card = forward ? null : (segments.map((seg) => multiMsgCard(seg)).find(Boolean) || null)
        const forwardId = String(forward?.data?.id ?? forward?.data?.resid ?? '')
          || (card?.expandable ? card.resId : '')
        const time = Number(node?.time) * 1000 || 0
        const row = { sender, text: card && !card.expandable ? cardText(card) : text, images, imageItems, forwardId, time }
        // 留在原地没展开的卡片：摘要层要把它算进「这段里还有 N 条没读到」
        if (card && !card.expandable) {
          row.cardTotal = card.total
          row.cardPreview = card.preview
        }
        // 以行对象为键：rows 会被 splice 变长，下标不再对应 nodes
        if (forward?.data) inlineOf.set(row, forward.data)
        return row
      })
      // 嵌套转发：外层只给了 [嵌套转发]，真正内容在 id 后面。
      // 只在调用方明确要 depth>0 时往下钻，默认调用（含用例）保持旧口径。
      let nestedCount = 0
      if (depth > 0) {
        for (const row of rows.slice()) {
          if (!row.forwardId) {
            // 没有 id 但有内联内容：读不了第二次，至少把里面的字读出来
            const inline = inlineOf.get(row)
            const inner = segmentsOf(inline?.content ?? inline?.message)
            const said = inner.map((seg) => {
              const one = segmentsOf(seg?.content ?? seg?.message)
              return (one.length ? one : [seg]).map(segmentText).join('').trim()
            }).filter(Boolean)
            if (said.length) row.text = `[内联转发 ${said.length} 条：${said.join(' / ').slice(0, 200)}]`
            continue
          }
          // 父节点本身也算一条；给嵌套内容留出余量，但不能无限长
          if (rows.length >= max + 120) break
          let nested = []
          try {
            nested = await this.getForward(row.forwardId, Math.min(60, max), depth - 1, book)
          } catch (error) {
            row.text = `[嵌套转发没读到：${String(error?.message || error).slice(0, 60)}]`
            continue
          }
          if (!nested.length) {
            row.text = `[嵌套转发：${nested.forwardNote || '里面没有可读的内容'}]`
            continue
          }
          // 父节点留一句「转了多少条」，让人知道下面那些是谁转的。
          // 里面还套着转发时单独点一句：否则「转发了 3 条」会被读成 3 个人发了言。
          const deep = nested.filter((one) => one && one.forwardId).length
          const own = nested.length - deep
          row.text = own
            ? (deep ? `[转发了 ${own} 条，另有 ${deep} 条是里面又套的转发]` : `[转发了 ${own} 条，内容见下]`)
            : `[里面套着 ${deep} 条转发]`
          const kids = nested.map((child) => ({
            ...child,
            text: '↳ ' + String(child.text || ''),
            time: child.time || row.time,
          }))
          // 插在父节点后面：追加到末尾会让内层内容跑到整段时间线之外
          rows.splice(rows.indexOf(row) + 1, 0, ...kids)
          nestedCount += kids.length
          if (rows.length >= max + 120) break
        }
      }
      // 不再因为 text 为空就整条删掉：图片、表情、@、卡片、嵌套转发
      // 本身也是「这条记录里发生了什么」，删掉之后时间线会出现看不见的空洞。
      const marked = markForwardMeta(rows, total, total > max)
      // 嵌进去多少条单独报：调用方要说明「外层 N 条，另有 M 条是里面套的」
      Object.defineProperty(marked, 'forwardNested', { value: nestedCount, enumerable: false })
      return marked
    } catch (error) {
      return note(markForwardMeta([], 0, false), `协议端没给出来（${String(error?.message || error).slice(0, 60)}），这段读不到`)
    }
  }

  /** 取文件的下载地址：群文件、私聊文件两条接口都试，最后退回 get_file */
  async fileUrl(input = {}) {
    const fileId = String(input.fileId || input.file || '')
    if (!fileId) return { ok: false, error: '没有文件标识' }
    const attempts = []
    if (input.groupId) {
      attempts.push(['get_group_file_url', { group_id: Number(input.groupId) || input.groupId, file_id: fileId, busid: Number(input.busid) || 0 }])
    }
    if (input.userId) {
      attempts.push(['get_private_file_url', { user_id: Number(input.userId) || input.userId, file_id: fileId }])
    }
    attempts.push(['get_file', { file_id: fileId }])
    for (const [action, params] of attempts) {
      try {
        const data = await this.sendRaw(action, params, 10000)
        const url = String(data?.url || data?.file || '')
        if (/^https?:/i.test(url)) return { ok: true, url }
        if (url && /^[A-Za-z]:[\\/]/.test(url)) return { ok: true, file: url }
        if (data?.base64) return { ok: true, base64: String(data.base64) }
      } catch {}
    }
    return { ok: false, error: '拿不到下载地址' }
  }

  /** 发 QQ 空间说说。协议端没这个接口时会明确报错，不假装发成功 */
  async sendQzone(content, ugcRight = 1) {
    const text = String(content || '').trim()
    if (!text) throw new Error('说说正文是空的')
    try {
      return await this.sendRaw('send_qzone_msg', { content: text.slice(0, 2000), ugc_right: Number(ugcRight) || 1 }, 15_000)
    } catch (error) {
      throw new Error(friendlySendError(error))
    }
  }

  /** 群里 @ 一个人再说一句话。只对群生效 */
  async sayAt(groupId, uin, text, options = {}) {
    const id = String(uin || '').replace(/\D/g, '')
    if (!id) throw new Error('要 @ 的 QQ 号是空的')
    const message = [
      { type: 'at', data: { qq: id } },
      { type: 'text', data: { text: ' ' + String(text || '') } },
    ]
    // @ 人重复了更扎眼 —— 群里所有人都看得见。
    //
    // 但口径和普通发言一样：**只拦同一轮生成内的重复**。
    // 跨轮次不再拦 —— 因为 @ 工具本身已有「每小时 3 次」「60 秒内不连发」
    // 两道限额（tools.mjs 里），复读风险已经被盖住了，
    // 再加一层静默拦截只会让「@ 出去的话没到」这种查不出原因的问题变多。
    const conversation = `group:${groupId}`
    const roundKey = String(options.roundKey || '')
    const dup = this.dedupe?.checkText(conversation, String(text || ''), roundKey)
    if (dup?.duplicate) {
      this.dedupe?.markSkipped()
      this.log?.('send_deduped', { scope: 'group', target: groupId, why: dup.reason })
      return { ok: false, duplicate: true, message_id: '', text: '', why: dup.reason }
    }
    try {
      const result = await this.sendRaw('send_group_msg', { group_id: Number(groupId) || groupId, message })
      this.dedupe?.noteText(conversation, String(text || ''), roundKey)
      return result
    } catch (error) {
      throw new Error(friendlySendError(error))
    }
  }


  async groupMembers(id) {
    try {
      const data = await this.sendRaw('get_group_member_list', { group_id: Number(id) || id }, 10000)
      return Array.isArray(data) ? data : []
    } catch {
      return []
    }
  }

  /** 删除好友；OneBot 标准动作，user_id 传数字 */
  async deleteFriend(userId) {
    const id = String(userId || '').replace(/\D/g, '')
    if (!id) throw new Error('没有好友 QQ 号')
    return this.sendRaw('delete_friend', { user_id: Number(id) || id }, 10000)
  }

  /** 同意/拒绝加好友申请；flag 是 OneBot request 事件里的凭据 */
  async setFriendRequest(flag, approve = true) {
    const token = String(flag || '').trim()
    if (!token) throw new Error('没有好友申请凭据 flag')
    return this.sendRaw('set_friend_add_request', {
      flag: token,
      approve: approve === true,
    }, 10000)
  }

  /** 同意/拒绝加群邀请或入群申请；flag 是 OneBot request 事件里的凭据 */
  async setGroupRequest(flag, approve = true, subType = 'add') {
    const token = String(flag || '').trim()
    if (!token) throw new Error('没有入群请求凭据 flag')
    return this.sendRaw('set_group_add_request', {
      flag: token,
      sub_type: String(subType || 'add'),
      approve: approve === true,
    }, 10000)
  }

  async leaveGroup(id) {
    await this.sendRaw('set_group_leave', { group_id: Number(id) || id, is_dismiss: false }, 10000)
    return { ok: true }
  }

  /** 通过协议端取图片：返回本地文件 / base64 / 新 url，避免只用过期 CDN 链接 */
  async getImage(file) {
    try {
      const data = await this.sendRaw('get_image', { file: String(file || '') }, 15000)
      return {
        file: String(data?.file || ''),
        url: String(data?.url || ''),
        base64: String(data?.base64 || ''),
      }
    } catch {
      return { file: '', url: '', base64: '' }
    }
  }

  /**
   * 让 QQ 自己做语音转文字。NapCat 的 fetch_ptt_text 直接调 NTQQ
   * 的 translatePtt2Text，中文短语音比外部识别器稳，也不用下载音频。
   */
  async getVoiceText(messageId) {
    const id = String(messageId || '').trim()
    if (!id) return { ok: false, error: '没有语音 message_id' }
    try {
      // NapCat 的 fetch_ptt_text 按数字 message_id 查 NTQQ 缓存；
      // 传字符串形式会直接“获取语音转文字结果失败”。
      const numeric = Number(id)
      const data = await this.sendRaw('fetch_ptt_text', {
        message_id: Number.isFinite(numeric) && numeric > 0 ? numeric : id,
      }, 20_000)
      const text = String(data?.text || '').trim()
      return text ? { ok: true, text } : { ok: false, error: 'QQ 没有返回语音文字' }
    } catch (error) {
      return { ok: false, error: String(error?.message || error) }
    }
  }

  /** 取语音文件；优先让协议端转成 wav，识别器只吃 wav */
  async getRecord(file) {
    try {
      const data = await this.sendRaw('get_record', { file: String(file || ''), out_format: 'wav' }, 15000)
      return { file: String(data?.file || ''), url: String(data?.url || ''), base64: String(data?.base64 || '') }
    } catch {
      return { file: '', url: '', base64: '' }
    }
  }

  /** 发一张本地图片（表情包）。file 为绝对路径；优先 base64，协议端读不到本地盘时也不会挂 */
  async sendImage(scope, target, file) {
    const local = String(file || '')
    if (!local) throw new Error('图片路径是空的')
    let data = null
    try {
      if (existsSync(local) && statSync(local).size <= 8 * 1024 * 1024) data = readFileSync(local)
    } catch {}
    const message = data
      ? [{ type: 'image', data: { file: 'base64://' + data.toString('base64') } }]
      : [{ type: 'image', data: { file: 'file:///' + local.replace(/\\/g, '/').replace(/ /g, '%20') } }]
    try {
      if (scope === SCOPE.GROUP) return await this.sendRaw('send_group_msg', { group_id: Number(target) || target, message })
      return await this.sendRaw('send_private_msg', { user_id: Number(target) || target, message })
    } catch (error) {
      this.#noteSendFailure('image', target, error)
      throw new Error(friendlySendError(error))
    }
  }

  /**
   * 撤回一条消息。只允许调用方先证明「这是自己刚发的」；
   * 通道层不做身份判断，只负责调 OneBot 的 delete_msg。
   */
  async recall(messageId) {
    const id = String(messageId || '').trim()
    if (!id) throw new Error('没有可撤回的消息 id')
    try {
      return await this.sendRaw('delete_msg', { message_id: id }, 8000)
    } catch (error) {
      this.#noteSendFailure('recall', '', error)
      throw new Error(friendlySendError(error))
    }
  }

  /** 发一句话。scope 决定调哪个接口 —— 这是唯一会用到 scope 的地方 */
  /**
   * 发一句话。scope 决定调哪个接口 —— 这是唯一会用到 scope 的地方。
   *
   * @param {string} scope
   * @param {string|number} target
   * @param {string} text
   * @param {object} [options]
   * @param {string} [options.roundKey] 本轮生成标识。同轮去重靠它，跨轮不拦
   */
  async say(scope, target, text, options = {}) {
    const raw = String(text || '')
    let message = raw
    if (/\[face:\d+\]/.test(raw)) {
      message = []
      let last = 0
      const re = /\[face:(\d+)\]/g
      let match
      while ((match = re.exec(raw))) {
        const before = raw.slice(last, match.index)
        if (before) message.push({ type: 'text', data: { text: before } })
        message.push({ type: 'face', data: { id: String(match[1]) } })
        last = match.index + match[0].length
      }
      const after = raw.slice(last)
      if (after) message.push({ type: 'text', data: { text: after } })
    }
    if (Array.isArray(message) ? message.length === 0 : !String(message).trim()) throw new Error('要发的内容是空的')

    // 引用回复：OneBot 的 reply 段要放在最前面，后面才是正文。
    // 没有 replyTo 时保持原来的字符串/数组形状，不改变普通发送。
    const replyTo = String(options.replyTo || '').trim()
    if (replyTo) {
      const body = Array.isArray(message)
        ? message
        : [{ type: 'text', data: { text: String(message) } }]
      message = [{ type: 'reply', data: { id: replyTo } }, ...body]
    }

    // 出口去重：**只拦同一轮生成内的重复**。
    //
    // 跨轮次一律放行 —— 主人再问一遍、深蓝再答一遍，那是正常的重新回答，
    // 不是复读。静默吞掉正常回答，主人的体感是「它坏了」，比复读难看得多。
    // 详见 decide/dedupe.mjs 顶部的口径说明。
    //
    // roundKey 由调用方给：同一轮生成用同一个 key，下一轮换新的。
    // 不给 → 内容去重不生效（宁可漏拦，不能误伤）。
    const conversation = scope === SCOPE.GROUP ? `group:${target}` : `private:${target}`
    const roundKey = String(options.roundKey || '')
    const dup = this.dedupe?.checkText(conversation, raw, roundKey)
    if (dup?.duplicate) {
      this.dedupe?.markSkipped()
      this.log?.('send_deduped', { scope, target, why: dup.reason })
      // 明确告诉上层「这条没发出去」，而不是假装发成功了。
      return { ok: false, duplicate: true, message_id: '', text: '', why: dup.reason }
    }

    const action = scope === SCOPE.GROUP ? 'send_group_msg' : 'send_private_msg'
    const params = scope === SCOPE.GROUP
      ? { group_id: Number(target) || target, message }
      : { user_id: Number(target) || target, message }
    try {
      const result = await this.sendRaw(action, params)
      // 记在真的发出去之后：先记后发的话，万一发送失败，
      // 这条就成了一堵假门 —— 下一条同样的内容会被误拦。
      this.dedupe?.noteText(conversation, raw, roundKey)
      return result
    } catch (error) {
      const why = String(error?.message || error)
      // 已经写进 socket、但等不到回执：通常是对面在生成回复时通道断了。
      // 这条不能直接丢 —— 放进 outbox，等重连后补发；否则用户看到的就是
      // 「它想了 77 秒，然后什么都没说」。
      if (/等通道回应超时/.test(why) && this.state() !== 'online' && this.#canQueue(action)) {
        this.#enqueue(action, params)
        this.runtime?.log?.('send_requeued', { scope, target, action, error: why.slice(0, 80) })
        return { ok: true, queued: true, message_id: '', text: raw }
      }
      this.#noteSendFailure('say', target, error)
      throw new Error(friendlySendError(error))
    }
  }

  /**
   * 亮一下「对方正在输入」。
   *
   * 这是 NapCat 的非标准接口（set_input_status），旧协议端根本没有；
   * 所以**失败不抛**：亮不出来只是少一点真实感，不该拖累一条已经生成好的回复。
   * event_type=1 是「正在输入」。取消（0）不发 —— 消息一落地，客户端自己就清掉了。
   */
  async inputStatus(scope, target) {
    const params = scope === SCOPE.GROUP
      ? { group_id: Number(target) || target, event_type: 1 }
      : { user_id: Number(target) || target, event_type: 1 }
    try {
      return await this.sendRaw('set_input_status', params, 3000)
    } catch {
      return null
    }
  }
}

/**
 * 把发送错误翻成人话。
 *
 * 这条链上有三层会报错，处置方式完全不同 —— 所以先分类再说话：
 *   · 本地/链路：还没连上、等通道回应超时      → 查通道（去设置看连没连上）
 *   · 协议端：retcode 非 0（群不存在、没权限）  → 查目标（群号/好友关系）
 *   · QQ 内核：NTEvent 里 result 非 0           → 查账号（风控/禁言），这层最容易被当成"插件坏了"
 *
 * 以前一律原样拼上「发送失败：」，用户只能看到一坨英文和一串数字，
 * 不知道该动账号、动群设置，还是动代码。翻成人话比留原文有用。
 */
export function friendlySendError(error) {
  const raw = String((error && error.message) || error || '').replace(/\s+/g, ' ').trim()

  if (/移出该群|移出群|你已被移出|已被踢|not in group|群聊.*不存在|group.*not.*exist/i.test(raw)) {
    return '发送失败：你已不在这个群（可能被移出或群已解散），先重新加群再试。'
  }
  // 链路层：这几句是本插件自己抛的（本文件的 sendRaw / ensureRetrying）
  if (/还没连上通道|等通道回应超时|通道正在断开/.test(raw)) {
    return '发送失败：和协议端的连接断了或者卡住了。去「设置 → QQ 连接」看一眼在线状态，必要时重连。'
  }
  // QQ 内核层：NTEvent 的 sendMsg 回执非 0。这类不是网络问题，是「这一条被 QQ 拒了」。
  if (/NodeIKernelMsgService\/sendMsg/i.test(raw)) {
    const code = (raw.match(/"result"\s*:\s*(-?\d+)/) || [])[1] || ''
    return `发送失败：QQ 内核拒绝了这条消息${code ? `（result ${code}）` : ''}。这不是网络问题。先拿手机 QQ 用同一个号发一条：手机也发不出就是账号被限制了（去 aq.qq.com 解限）；手机能发就查这个群有没有禁言、或者换个群再试。`
  }
  if (/禁言|mute|silence|仅管理员/i.test(raw)) {
    return '发送失败：这个群现在不让你发（可能被禁言，或设成了仅管理员发言）。'
  }
  if (/单向好友|not friend|不在好友|拉黑|blacklist|拒绝接收/i.test(raw)) {
    return '发送失败：对方可能已经删了你或拉黑了你，这条发不出去。'
  }
  return '发送失败：' + raw.slice(0, 160)
}
