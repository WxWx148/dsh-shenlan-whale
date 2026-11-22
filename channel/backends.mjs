/**
 * channel/backends.mjs — 「现在连哪个协议端」的唯一判定处。
 *
 * 为什么要有这一层：
 *   NapCat 和 SnowLuma 吐的都是标准 OneBot v11，通道层根本不需要认识它们是谁，
 *   只需要知道「连哪个地址、带哪个令牌」。但两边的令牌不一样（各自生成），
 *   所以「换后端」如果只改一个 `channel.token`，就得让用户自己记两套令牌、
 *   来回复制 —— 复制错了的表现是「连不上」，而不是「令牌不对」，很难自查。
 *
 * 做法：每个后端各存一份地址与令牌，`channel.backend` 只是选择器。
 *   `activeEndpoint()` 把「选了谁」翻译成「这次连接用什么」，通道层只认它的结果。
 *   （不叫 endpointOf：napcat.mjs 里已有一个同名的「解析 ws 地址」纯函数，
 *    两个星号导出同名会让整个门面加载失败 —— 这是实测踩到的，不是猜的。）
 *
 * 三条纪律：
 *   1. 纯函数、不碰磁盘、不读进程 —— 能离线测，也能被面板和诊断共用；
 *   2. 某个后端没填时回落到 `channel.wsUrl` / `channel.token`：
 *      老配置（只有一个 token）不用迁移、不用重填，升级后照常能用；
 *   3. 不认识的值一律当 napcat，绝不因为一个拼错的值让通道连不上。
 */

/** 两个后端的机器值。存进配置、写进审计，**不要**翻译成中文再比。 */
export const BACKEND = Object.freeze({
  NAPCAT: 'napcat',
  SNOWLUMA: 'snowluma',
})

export const BACKEND_IDS = Object.freeze([BACKEND.NAPCAT, BACKEND.SNOWLUMA])

/**
 * 面板上给人看的话。
 *
 * 写得比「NapCat / SnowLuma」更具体，是因为选错这一项的表现完全一样（连不上），
 * 但代价不一样：NapCat 是独立登录（新设备），SnowLuma 是注入已登录的桌面 QQ。
 */
export const BACKEND_LABELS = Object.freeze({
  napcat: 'NapCat：独立登录协议端（自己扫码/票据，算一次新设备登录）',
  snowluma: 'SnowLuma：注入已登录的桌面 QQ（借真人会话，不新增登录）',
})

/** 选的是哪个后端。任何脏值都当 napcat：默认值就是最安全的那条路。 */
export function backendOf(config) {
  const raw = String(config?.channel?.backend || '').trim().toLowerCase()
  return BACKEND_IDS.includes(raw) ? raw : BACKEND.NAPCAT
}

/** 另一个后端是谁。切模式时用得上，省得调用方再写一遍三元。 */
export function otherBackend(id) {
  return id === BACKEND.SNOWLUMA ? BACKEND.NAPCAT : BACKEND.SNOWLUMA
}

/**
 * 这次连接真正要用的地址与令牌。
 *
 * 回落规则写在明面上：某个后端没填地址/令牌，就用 `channel.wsUrl` / `channel.token`。
 * 这不是「兼容老版本」的临时妥协，而是有用的默认 —— 两个后端常常就是同一个 127.0.0.1:3001，
 * 只有令牌不同；用户只想填一个不同的令牌时，不必把地址也抄一遍。
 *
 * @returns {{backend:string, wsUrl:string, token:string, inherited:{wsUrl:boolean, token:boolean}}}
 *   `inherited` 只用于诊断措辞（「用的是兜底值」），不参与连接判断。
 */
export function activeEndpoint(config) {
  const channel = config?.channel || {}
  const backend = backendOf(config)
  // 显式逐项读取，不做 `channel.backends?.[backend]` 的动态取值：
  // 动态取值读不出「谁在读哪个键」，`check-config-consumers` 会把它们全判成空转。
  const napcatUrl = channel.backends?.napcat?.wsUrl
  const napcatToken = channel.backends?.napcat?.token
  const snowlumaUrl = channel.backends?.snowluma?.wsUrl
  const snowlumaToken = channel.backends?.snowluma?.token
  const own = backend === BACKEND.SNOWLUMA
    ? { wsUrl: snowlumaUrl, token: snowlumaToken }
    : { wsUrl: napcatUrl, token: napcatToken }
  const wsUrl = String(own.wsUrl || channel.wsUrl || '').trim()
  const token = String(own.token || channel.token || '').trim()
  return {
    backend,
    wsUrl,
    token,
    inherited: {
      wsUrl: !String(own.wsUrl || '').trim(),
      token: !String(own.token || '').trim(),
    },
  }
}

/**
 * 切模式要做的三件事（顺序有意义）。
 *
 * 互斥不是靠额外的开关，而是靠端口：两个后端都监听 3001，谁先起来谁占着。
 * 所以顺序必须是「先停旧的 → 再起新的 → 最后重连」，反过来的表现是
 * 「新的起不来（端口被占），旧的被顶掉了」—— 两个都不通。
 *
 * 返回值只是计划，不执行：执行需要碰进程，那属于登录层（napcat / snowluma）。
 */
export function switchPlan(from, to) {
  const a = BACKEND_IDS.includes(from) ? from : BACKEND.NAPCAT
  const b = BACKEND_IDS.includes(to) ? to : BACKEND.NAPCAT
  if (a === b) return { changed: false, stop: [], start: [], steps: [] }
  return {
    changed: true,
    stop: [a],
    start: [b],
    steps: [`停掉 ${a}`, `启动 ${b}`, '按新后端的令牌重连通道'],
  }
}

/**
 * watchdog 该不该动手。
 *
 * 三种，别搞混：
 *   auto    自动模式（默认）：协议端归插件管，掉线就救。
 *   rescue  手动模式，但**这次已经连上过 QQ**：那是你亲手点起来的，崩了当然要接住。
 *   idle    手动模式，而且从没连上过：这不是故障，是你还没点「启动」—— 一根手指都别动。
 *
 * 就是 `idle` 这一条救过一次火：曾经把整个手动模式都判成 idle，
 * 于是「连上之后掉线也不救」；反过来不判，开机就成了每分钟拉起一次进程、
 * 反复往 QQ 里注入（窗口狂弹、风扇狂转）。分界线是「有没有真的连上过」。
 */
export function watchdogPolicy(config, everOnline) {
  if (config?.channel?.autoStartBackend !== false) return 'auto'
  return everOnline === true ? 'rescue' : 'idle'
}
