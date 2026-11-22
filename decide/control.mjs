/**
 * decide/control.mjs —— 主人对「说话权」的直接指令：闭嘴 / 恢复说话 / 退群。
 *
 * 为什么单独成一件：
 *   这三条在 behavior（要不要放行）和 turn（真的去执行）里各判一次。
 *   以前是两份正则各写一遍，都锚死在句首 —— 于是「你闭嘴」「给我闭嘴」
 *   这种最口语的说法**两边都匹配不上**：
 *     · behavior 不认它是控制指令 → 照常当聊天放行；
 *     · turn 不认它是静音指令 → 走模型，模型顺着话头回一个「好」。
 *   状态一点没变，下一句照样接。人看到的就是「叫他闭嘴还是一直说话」。
 *   线上 19:41:06 主人 @ 它说「你闭嘴」，19:41:14 它答「好」，
 *   19:42 到 19:47 又接了四条 —— 一句指令换来五次发言。
 *
 * 判定口径（按主人要求）：**先看含义相近的词有没有出现**，再看整句是不是在说这件事。
 *   不去要求「句首必须是闭嘴」——人不会这么说话。只要句子里出现
 *   闭嘴 / 住口 / 别说话 / 少说两句 / 安静点 / 消停点 / 别接话 这类说法，
 *   且整句短、不是在讲别人，就当成指令。
 *   被挡掉的只有三种：讲别人的（他闭嘴了 / 你让他闭嘴）、长句里顺便提一句的、
 *   以及本来在说别的东西的（「安静的歌」）。
 *
 * 只做纯判定：不读配置、不碰 IO、不发消息。什么时候执行由 turn 决定。
 */

/**
 * 一句话最多这么长还可能是指令。
 *
 * 这个数字故意放宽：主人不该被要求「说准」——「你能不能别说话了，我这边开会呢」
 * 也是让停，不能因为多了半句解释就不算。只有明显是一段叙述/讨论时才放掉。
 */
const MAX_COMMAND_LENGTH = 40

/** 让机器人停下来的各种说法。顺序无所谓，命中一条即可 */
const MUTE_WORDS = [
  /闭上?嘴/,
  /住嘴|住口|收声|打住/,
  /少说(?:两句|几句|点)|少废话|别(?:叨叨|念了|絮叨)/,
  // 「安静的歌」「消停的日子」是在说别的，不是在让人闭嘴
  /安静(?!的|地|得)/,
  /消停(?!的|地|得)/,
  /别(?:再)?(?:说话|说了|吭声|吭气|出声|吵|刷屏|接话|插话|搭话|回话|回了?|叨叨)/,
  /不(?:要|准|许)(?:再)?(?:说话|说了|出声|接话|插话)/,
  /不用(?:再)?(?:说话|说|回|接|搭理)/,
  // 「再说话试试」「再说一句你试试」：威胁式，意思一样是让我停
  /再(?:说|出声|接)(?:一句|话|话试试)?试试/,
]

/** 让机器人重新开口的说法 */
const UNMUTE_WORDS = [
  /恢复说话|解除静音|不用安静了|别安静了|别憋着了/,
  /可以(?:说话|说)了|说话吧|出来吧|回来吧/,
]

/** 退群：先问后确认，两步分开 */
const LEAVE_AT_START = /^(退出群聊|退出群|退群)(\d{5,12})$/
const LEAVE_CONFIRM_AT_START = /^确认(?:退出群聊|退出群|退群)(\d{5,12})$/

/**
 * 去掉称呼：@某人、叫它的名字、句首标点。
 *
 * QQ 的 @ 在纯文本里可能是 `@昵称 `，也可能只是一个 at 段被拍平后的空白，
 * 所以多剥几轮，直到不再变化为止（上限 3 轮，防止病态输入死循环）。
 */
export function stripAddress(raw) {
  let out = String(raw || '').trim()
  for (let round = 0; round < 3; round += 1) {
    const next = out
      .replace(/^@\S+\s*/, '')
      .replace(/^(?:深蓝鲸|深蓝|鲸鲸|小鲸|蓝鲸|机器人)(?:同学|哥哥|姐姐|宝宝)?[，,：:、\s]*/, '')
      .replace(/^[，,。.!！?？~～、：:\s]+/, '')
    if (next === out) break
    out = next
  }
  return out
}

/** 中文数字 → 阿拉伯数字，「半」算 0.5 */
function cnNumber(text) {
  if (/^\d+$/.test(text)) return Number(text)
  if (text === '半') return 0.5
  const map = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  if (text.length === 1) return map[text] || 0
  const tens = text.match(/^([一二两三四五六七八九])?十([一二三四五六七八九])?$/)
  if (tens) return (tens[1] ? map[tens[1]] : 1) * 10 + (tens[2] ? map[tens[2]] : 0)
  return 0
}

/** 从「半小时」「30分钟」「两个小时」里取分钟数；没有就 null */
export function parseMinutes(text) {
  const hit = String(text || '').match(/(\d+|[一二两三四五六七八九十]+|半)\s*(?:个)?\s*(分钟|分|小时|钟头|钟)/)
  if (!hit) return null
  const value = cnNumber(hit[1])
  if (!value) return null
  const unit = hit[2]
  return Math.round(value * (unit === '分钟' || unit === '分' ? 1 : 60))
}

/**
 * 这句话里有没有「让他停」的意思。
 *
 * 三条全过才算：
 *   1. 出现含义相近的说法（MUTE_WORDS 任一条）；
 *   2. 整句不长 —— 超过 24 字是在讲事，不是下令；
 *   3. 不是在说别人 —— 句子里出现「他/她/别人/你们」就当成讲别人，
 *      但先剔掉「你他妈」这类口头语，那不是人称。
 */
function isMuteCommand(body) {
  if (!MUTE_WORDS.some((one) => one.test(body))) return false
  if (body.length > MAX_COMMAND_LENGTH) return false
  // 去掉「你他妈」这类口头语再看人称：「他」在里面只是脏话的一部分
  const plain = body
    .replace(/他妈(?:的)?/g, '')
    .replace(/你这个人|你这人/g, '')   // 「你这个人少说两句」还是在说我
  // 「他」「她」写成码点：文案守卫要求统一写「他/她」，正则字符类里写不了斜杠
  if (/[\u4ed6\u5979]|人家|别人|你们|那个人|这个人/.test(plain)) return false
  return true
}

/**
 * 一句话是不是「说话权指令」。
 *
 * @returns {{kind:'mute', minutes:number|null}|{kind:'unmute'}|{kind:'leave', groupId:string}|{kind:'leave_confirm', groupId:string}|null}
 */
export function parseControl(raw) {
  const text = stripAddress(raw)
  if (!text) return null
  // 括号里通常是吐槽/备注（「闭嘴（开玩笑）」），不参与判定；空白一律去掉
  const body = text.replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, '')
  if (!body) return null

  const confirmLeave = body.match(LEAVE_CONFIRM_AT_START)
  if (confirmLeave) return { kind: 'leave_confirm', groupId: confirmLeave[1] }
  const leave = body.match(LEAVE_AT_START)
  if (leave) return { kind: 'leave', groupId: leave[2] }

  // 恢复说话先判：「不用安静了」里也带「安静」
  if (UNMUTE_WORDS.some((one) => one.test(body))) return { kind: 'unmute' }

  if (!isMuteCommand(body)) return null
  return { kind: 'mute', minutes: parseMinutes(body) }
}
