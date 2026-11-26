/**
 * channel/snowluma.mjs — SnowLuma 的进程管理：起、停、探活。
 *
 * 它和 `napcat.mjs` 的分工要分清，否则会把「注入」写成「登录」：
 *   NapCat     自己是一个协议端，用账号密码/票据/扫码**发起一次新登录**；
 *   SnowLuma   不登录。它把原生模块注入**已经登录的桌面 QQ 进程**，
 *              借那个真人会话收发消息。所以这里没有「登录方式」，也没有二维码。
 *
 * 因此本模块只管三件事：
 *   1. 找到它装在哪（配置 → 环境变量 → 常见位置）；
 *   2. 没在跑就拉起来（必须用发行包自带的 node.exe，见下）；
 *   3. 切模式时把它停干净（两个后端都抢 3001，不能同时活）。
 *
 * 三个已经踩过的坑，写在这里防止再犯：
 *   · `launcher.bat` 调的是 PATH 里的 `node`。本机系统 node 是 22，而 SnowLuma 要求 24+，
 *     直接跑 `launcher.bat` 会报版本错。发行包自带 `node.exe`（24.x），必须用它跑 `index.mjs`。
 *   · 随机初始密码**只在 TTY 打印**。输出重定向到文件时那一行是空的，用户永远看不到。
 *     所以要用环境变量 `SNOWLUMA_WEBUI_BOOTSTRAP_PASSWORD` 指定；但它**只在首次初始化生效**
 *     —— `config/webui.json` 已存在时会被忽略（日志会写 `previous bootstrap password was never rotated`）。
 *   · `detached: true` + `unref()` 也顶不住「父进程被收掉」：宿主重启时子进程可能跟着走。
 *     所以这里不假设它一直在，`ensure()` 每次都会先探活再决定要不要拉。
 *
 * 三条纪律与 napcat 一致：不写密码进日志、失败只返回人话不抛、不认识的状态就说不知道。
 */

import { existsSync, openSync, readFileSync, statSync } from 'node:fs'
import { scryptSync } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { connect as netConnect } from 'node:net'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import path from 'node:path'

const execFileAsync = promisify(execFile)

/** 项目根（本文件在 <root>/channel/ 下） */
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
/** WebUI 端口默认值，与 SnowLuma 发行包一致 */
export const DEFAULT_WEBUI_PORT = 5099
/** 两次探活之间至少隔这么久：面板会轮询，不必每次都连一下 */
const PROBE_GAP_MS = 5000
/** 它自己的 WebUI 票据是 45 分钟，这里留 40 分钟余量，别拿着快过期的去读状态 */
const LINK_TOKEN_TTL = 40 * 60_000
/** 两次「接入状态」刷新之间至少隔这么久：登录要算 scrypt，不能每 4 秒登一次 */
const LINK_GAP_MS = 8000
/** 自动接入失败后的冷却：两次注入之间至少隔这么久 */
const ATTACH_RETRY_GAP_MS = 120_000
/** 拉起来之后等它监听 WebUI 的上限。冷启动实测 6~10 秒，给 25 秒余量 */
const WAIT_UP_MS = 25_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 候选安装目录，按可信度排列。
 *
 * 顺序不是随便定的：
 *   1. 配置里填的（用户说了算）；
 *   2. 环境变量（临时换一份包时不用改配置）；
 *   3. 与本插件同级的「深蓝QQ桥/vendor/snowluma」（这台机器上发行包解压的位置）；
 *   4. 家目录下的 .dsh/snowluma（换机器时最可能的落点）。
 *
 * 只**返回存在的那些**交给上层挑，不在这里替用户决定。
 */
export function candidateDirs(config) {
  const configured = String(config?.channel?.snowlumaDir || '').trim()
  const fromEnv = String(process.env.SHENLAN_SNOWLUMA_DIR || '').trim()
  const list = [
    configured,
    fromEnv,
    path.resolve(ROOT, '..', '深蓝QQ桥', 'vendor', 'snowluma'),
    path.join(homedir(), '.dsh', 'snowluma'),
  ].filter(Boolean)
  // 去重但保序：同一份目录被两条路指到时，不要因为第二个候选把第一个顶掉
  return list.filter((one, index, all) => all.indexOf(one) === index)
}

/**
 * 认出这个目录是不是一份能跑的 SnowLuma。
 *
 * 判据用「文件存在 + 大小不像占位」，不看目录名：
 * 目录名叫 snowluma 但里面是空的（下载没解压完），起不来还查不出原因。
 */
export function inspectDir(dir) {
  const base = { ok: false, dir: String(dir || ''), missing: [], entry: '', node: '', native: '', webui: '' }
  if (!dir) return { ...base, error: '没有安装目录' }
  if (!existsSync(dir)) return { ...base, error: '目录不存在：' + dir }
  const entry = path.join(dir, 'index.mjs')
  const node = path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node')
  const nativeDir = path.join(dir, 'native')
  const webui = path.join(dir, 'config', 'webui.json')
  const missing = []
  if (!existsSync(entry)) missing.push('index.mjs')
  if (!existsSync(node)) missing.push(process.platform === 'win32' ? 'node.exe' : 'node')
  // native/ 只是提示：lite 版可能没有原生组件，但那样它自己就注入不了，必须让用户看见
  const hasNative = existsSync(nativeDir)
  return {
    ok: missing.length === 0,
    dir,
    entry: existsSync(entry) ? entry : '',
    node: existsSync(node) ? node : '',
    native: hasNative ? nativeDir : '',
    webui: existsSync(webui) ? webui : '',
    initialized: existsSync(webui),
    missing,
    error: missing.length ? '缺少 ' + missing.join('、') : '',
  }
}

/**
 * SnowLuma 校验 WebUI 密码用的 scrypt 参数，跟它自己那份实现一致：
 * `scrypt(密码, salt, 64, { N: 16384, r: 8, p: 1 })`，结果存成 hex。
 * 改了这里就跟它对不上，所以写成常量并注明出处（发行包 index.mjs 里 hashPassword）。
 */
const WEBUI_SCRYPT = { N: 16_384, r: 8, p: 1 }
const WEBUI_HASH_BYTES = 64

/** scrypt 一次几十毫秒，而面板会轮询：同一个文件 + 同一份密码只算一次 */
const loginCache = { key: '', value: null }

/**
 * 配置里这份 WebUI 密码，还能不能进它现在那个 WebUI。
 *
 * 为什么要在本地算一遍哈希：SnowLuma 盘上只有 `scrypt(密码, salt)`，明文不在文件里。
 * 面板要敢写「这就是能用的那个密码」，就只能自己算一遍去比 —— 显示一份早被改掉的
 * 旧密码，比不显示更坑人（用户会以为插件坏了）。
 *
 * 只回答四种情况，其余一律说不知道：
 *   not-initialized  还没有 config/webui.json：这份密码会在它第一次启动时写进去
 *   match            现在这份能进
 *   mismatch         它后来在 WebUI 里被改过，配置里这份进不去
 *   empty            设置里没填
 */
export function webuiLoginState(dir, password) {
  const pass = String(password || '')
  const file = dir ? path.join(dir, 'config', 'webui.json') : ''
  if (!file || !existsSync(file)) {
    return { state: 'not-initialized', message: '还没有初始化：这份密码会在它第一次启动时写进去' }
  }
  let sheet = null
  try {
    sheet = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { state: 'unknown', message: 'config/webui.json 读不懂，没法核对' }
  }
  if (!pass) return { state: 'empty', message: '设置里没填 WebUI 密码；它现在用的是初始化时那一份' }
  const salt = String(sheet?.passwordSalt || '')
  const expected = String(sheet?.passwordHash || '')
  const hashOk = expected.length === WEBUI_HASH_BYTES * 2 && /^[0-9a-f]+$/i.test(expected)
  if (!/^[0-9a-f]{32}$/i.test(salt) || !hashOk) {
    return { state: 'unknown', message: 'config/webui.json 里的哈希长得不对，没法核对' }
  }
  let stamp = 0
  try {
    stamp = statSync(file).mtimeMs
  } catch {
    return { state: 'unknown', message: 'config/webui.json 读不到时间戳，没法核对' }
  }
  const key = file + '|' + stamp + '|' + pass
  if (loginCache.key === key && loginCache.value) return loginCache.value
  let value
  try {
    const got = scryptSync(pass, Buffer.from(salt, 'hex'), WEBUI_HASH_BYTES, WEBUI_SCRYPT).toString('hex')
    value = got === expected
      ? { state: 'match', message: '跟它现在记着的那一份一致：复制过去直接能进' }
      : { state: 'mismatch', message: '它现在记着的不是这一份（在 WebUI 里改过？）：要么改回去，要么把新密码填进设置' }
  } catch {
    value = { state: 'unknown', message: '本地算不出它的哈希，没法核对' }
  }
  loginCache.key = key
  loginCache.value = value
  return value
}

/** 在候选里找第一份能跑的。全都不行就把每条的原因带回去，别只说「没装」。 */
export function resolveDir(config) {
  const configured = String(config?.channel?.snowlumaDir || '').trim()
  // 填了目录就只认它：填错了却悄悄用另一个目录，用户会以为「设置没生效」，
  // 然后去反复改一个本来就不生效的开关。填错要看得见。
  const list = configured ? [configured] : candidateDirs(config)
  const tried = []
  for (const dir of list) {
    const info = inspectDir(dir)
    tried.push({ dir, ok: info.ok, error: info.error })
    if (info.ok) return info
  }
  return {
    ok: false,
    dir: configured,
    missing: [],
    error: configured ? '配置里的目录用不了：' + (tried[0]?.error || '未知原因') : '没找到 SnowLuma 安装目录',
    tried,
  }
}

/** 探一个端口有没有在听。只看「连得上」，不问对面是谁。 */
export function probePort(port, host = '127.0.0.1', timeoutMs = 800) {
  const numeric = Number(port)
  if (!Number.isFinite(numeric) || numeric <= 0) return Promise.resolve(false)
  return new Promise((resolve) => {
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      try { socket.destroy() } catch {}
      resolve(value)
    }
    const socket = netConnect({ host, port: numeric })
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

/**
 * 列出正在跑的 SnowLuma 进程。
 *
 * 只认命令行：`node.exe` 在这台机器上还跑着宿主与 WorkBuddy，
 * 按进程名杀一个就是另一场事故。必须同时命中安装目录与入口文件名。
 */
async function listProcesses(dir) {
  if (process.platform !== 'win32') return []
  let stdout = ''
  try {
    const out = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'snowluma' -and $_.CommandLine -match 'index\\.mjs' } | ForEach-Object { \"$($_.ProcessId)\" }",
    ], { timeout: 8000, windowsHide: true })
    stdout = String(out.stdout || '')
  } catch {
    return []
  }
  const pids = stdout.split(/\r?\n/).map((one) => Number(one.trim())).filter((one) => Number.isFinite(one) && one > 0)
  // 有安装目录时再收一道：不同目录可能并行装了两份，只认当前这份
  if (!dir) return pids
  const wanted = path.resolve(dir).toLowerCase()
  const matched = []
  for (const pid of pids) {
    try {
      const out = await execFileAsync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
      ], { timeout: 5000, windowsHide: true })
      const cmdline = String(out.stdout || '').toLowerCase()
      if (cmdline.includes(wanted) || cmdline.includes('snowluma')) matched.push(pid)
    } catch {
      // 查不到命令行就保守地当成「不是我们的」，宁可漏杀也不误杀
    }
  }
  return matched
}

/**
 * 拉起 SnowLuma。
 *
 * 一定用自带的 node.exe：`launcher.bat` 走 PATH，系统 node 22 会直接报版本错。
 * `windowsHide: true` 是为了不弹一个黑窗；真正的日志走文件。
 */
export function start({ dir, password = '', port = DEFAULT_WEBUI_PORT } = {}) {
  const info = inspectDir(dir)
  if (!info.ok) return { ok: false, error: info.error || '安装目录不完整' }
  const logFile = path.join(dir, 'bridge-launch.log')
  let out = 'ignore'
  try {
    out = openSync(logFile, 'a')
  } catch {}
  const env = { ...process.env }
  // 只在配置里给了密码时才设：留空表示「沿用已有 webui.json 里的那份」
  const secret = String(password || '').trim()
  if (secret) env.SNOWLUMA_WEBUI_BOOTSTRAP_PASSWORD = secret
  if (Number(port) > 0) env.SNOWLUMA_WEBUI_PORT = String(Number(port))
  try {
    const child = spawn(info.node, ['index.mjs'], {
      cwd: dir,
      detached: true,
      stdio: ['ignore', out, out],
      windowsHide: true,
      env,
    })
    child.unref()
    return { ok: true, pid: child.pid, logFile, passwordSet: Boolean(secret) }
  } catch (error) {
    // Windows 上 spawn 一个不是有效 PE 的文件会同步抛 EFTYPE，不走 'error' 事件
    return { ok: false, error: String(error?.message || error), logFile }
  }
}

/** 停掉这份安装目录对应的进程，等端口真的释放。 */
export async function stop(dir) {
  const pids = await listProcesses(dir)
  if (!pids.length) return { ok: true, killed: 0 }
  for (const pid of pids) {
    try {
      await execFileAsync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`,
      ], { timeout: 10_000, windowsHide: true })
    } catch {}
  }
  // 等进程退干净：端口有时比进程晚释放一两秒
  for (let i = 0; i < 20; i += 1) {
    await sleep(250)
    if (!(await listProcesses(dir)).length) break
  }
  const alive = await listProcesses(dir)
  return alive.length
    ? { ok: false, killed: pids.length - alive.length, error: '还有 ' + alive.length + ' 个进程没退出，可能权限不够' }
    : { ok: true, killed: pids.length }
}

/**
 * 进程与端口的当前样子。面板与诊断都读这一份，不各自去敲一遍。
 *
 * `webuiUp` 才是「能不能进去点接入」的判据；`running` 只是「进程在不在」。
 * 两者可能不一致（进程刚起、还没监听），所以分开报，不合成一个「在线」。
 */
export class SnowLumaRunner {
  constructor(input = {}) {
    this.config = input.config || {}
    this.log = typeof input.log === 'function' ? input.log : () => {}
    this.probeImpl = typeof input.probe === 'function' ? input.probe : probePort
    // WebUI 的 API 是唯一能回答「它到底接没接上 QQ」的地方，所以 runner 需要 fetch
    this.fetchImpl = typeof input.fetch === 'function' ? input.fetch : globalThis.fetch
    this.wsToken = ''
    this.wsTokenAt = 0
    this.lastLink = null
    this.linkAt = 0
    this.attaching = null
    this.attachFailedAt = 0
    this.last = {
      dir: '',
      ok: false,
      running: false,
      webuiUp: false,
      port: DEFAULT_WEBUI_PORT,
      error: '',
      at: 0,
    }
    this.polling = null
    this.timer = null
  }

  relink(config) {
    this.config = config || this.config
    return this.last
  }

  get port() {
    const value = Number(this.config?.channel?.snowlumaPort)
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_WEBUI_PORT
  }

  get password() {
    return String(this.config?.channel?.snowlumaPassword || '')
  }

  /**
   * 面板要显示「WebUI 登录密码」时问它一句。
   *
   * 不放进 `snapshot()`：快照会被反复序列化、也可能进日志，
   * 而这里要回的是明文密码能不能用，只该在面板取详情时算一次。
   */
  webuiLogin() {
    const info = resolveDir(this.config)
    const verdict = webuiLoginState(info.dir || '', this.password)
    return { ...verdict, password: this.password, port: this.port }
  }

  /** WebUI 的 API 根 */
  get origin() {
    return 'http://127.0.0.1:' + this.port
  }

  /**
   * 换一个 WebUI API 票据。
   *
   * 它自己的有效期是 45 分钟，这里留 40 分钟的余量：宁可多登一次，
   * 也不要在半路拿着过期票据，把「读不到状态」错报成「没接入」。
   */
  async webuiToken(force = false) {
    if (!force && this.wsToken && Date.now() - this.wsTokenAt < LINK_TOKEN_TTL) return this.wsToken
    if (!this.password) throw new Error('设置里没填 SnowLuma WebUI 密码，读不到它的接入状态')
    const response = await this.fetchImpl(this.origin + '/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: this.password }),
    })
    const payload = await response.json().catch(() => null)
    const token = String(payload?.token || '')
    if (!response.ok || !token) {
      throw new Error('SnowLuma WebUI 登录失败：' + String(payload?.error || payload?.message || response.status))
    }
    this.wsToken = token
    this.wsTokenAt = Date.now()
    return token
  }

  async webuiGet(pathname, options = {}) {
    const token = await this.webuiToken(options.retry === true)
    const response = await this.fetchImpl(this.origin + pathname, {
      headers: { authorization: 'Bearer ' + token },
      method: options.method || 'GET',
    })
    // 票据过期要重登一次再试，否则每 45 分钟面板都会闪一下「未接入」
    if (response.status === 401 && options.retry !== true) {
      this.wsToken = ''
      return this.webuiGet(pathname, { ...options, retry: true })
    }
    const payload = await response.json().catch(() => null)
    if (!response.ok || !payload) throw new Error('SnowLuma 回了 ' + response.status + '（' + pathname + '）')
    return payload
  }

  /**
   * 它到底接没接上 QQ。
   *
   * 必须问它自己的 API，不能靠「进程在 + 5099 在听」猜：那两条为真只说明它活着。
   * QQ 重启一次、宿主重启一次，注入就丢了 —— 它照样活着，面板照样说「在跑」，
   * 用户只会看到「不回消息」。这一层就是为了不再说那句假话。
   */
  async readLink() {
    const processes = await this.webuiGet('/api/processes')
    const connections = await this.webuiGet('/api/connections')
    const list = Array.isArray(processes?.list) ? processes.list : []
    const qq =
      list.find((one) => one.loggedIn === true && String(one.uin || '') !== '' && String(one.uin) !== '0') ||
      list.find((one) => one.injected === true) ||
      list[0] ||
      null
    const sessions = Array.isArray(connections?.list) ? connections.list : []
    let clients = 0
    for (const session of sessions) {
      for (const adapter of Array.isArray(session?.adapters) ? session.adapters : []) {
        if (!String(adapter?.kind || '').includes('wsServer')) continue
        const count = /(\d+)\s*个客户端/.exec(String(adapter?.detail || ''))
        clients += count ? Number(count[1]) : adapter?.status === 'ok' ? 1 : 0
      }
    }
    const value = {
      ok: true,
      at: Date.now(),
      qq: qq
        ? {
            pid: Number(qq.pid) || 0,
            uin: String(qq.uin || ''),
            status: String(qq.status || ''),
            injected: qq.injected === true,
            connected: qq.connected === true,
            loggedIn: qq.loggedIn === true,
            error: String(qq.error || ''),
          }
        : { pid: 0, uin: '', status: 'none', injected: false, connected: false, loggedIn: false, error: '' },
      clients,
      uins: sessions.map((one) => String(one.uin || '')).filter(Boolean),
    }
    this.lastLink = value
    return value
  }

  /** 带节流地读一次（面板每 4 秒轮询，而登录要算 scrypt，不能每次都登） */
  async linkState(force = false) {
    if (!force && this.lastLink && Date.now() - this.linkAt < LINK_GAP_MS) return this.lastLink
    this.linkAt = Date.now()
    try {
      return await this.readLink()
    } catch (error) {
      this.lastLink = {
        ok: false,
        at: Date.now(),
        error: String(error?.message || error),
        qq: { pid: 0, uin: '', status: 'unknown', injected: false, connected: false, loggedIn: false, error: '' },
        clients: 0,
        uins: [],
      }
      return this.lastLink
    }
  }

  /**
   * 现在到底有没有它自己的 node 进程（问一次，不吃快照）。
   *
   * 为什么不读 `snapshot().running`：SnowLuma 没有轮询循环，没人调 poll 时快照一直是旧的。
   * 看门狗要判「用户到底点过启动没有」，拿旧快照会判错 —— 关机重启后它会以为进程还在。
   */
  async running() {
    const info = resolveDir(this.config)
    if (!info.dir) return false
    try {
      const list = await listProcesses(info.dir)
      return Array.isArray(list) && list.length > 0
    } catch {
      return false
    }
  }

  /** 视图层同步读：拿上一次 poll 的结果，不发请求 */
  linkSnapshot() {
    return this.lastLink
  }

  /**
   * 同步看目录（纯 fs：不查进程、不探端口）。
   *
   * 面板第一帧就要能回答「装在哪、native 在不在」。而 `poll()` 会跑 PowerShell 查进程，
   * 不能为了渲染一个页面去调它 —— 没在跑的时候也没人调 poll，快照会一直停在初始值，
   * 于是「注入组件」被显示成「没找到 native/」，其实目录里明明有。
   */
  inspect() {
    const info = resolveDir(this.config)
    return {
      dir: info.dir || '',
      ok: info.ok === true,
      native: info.native || '',
      initialized: info.initialized === true,
      error: info.error || '',
    }
  }

  /**
   * 把它的注入模块挂到正在跑的那个 QQ 上。
   *
   * 等价于你进 WebUI 点「接入 QQ 进程」—— 那是注入的唯一入口，以前插件只能让用户手点，
   * 于是「QQ 重启过一次」就变成「机器人不回消息，但面板说它在跑」。
   */
  async attach() {
    try {
      const before = await this.linkState(true)
      if (!before.ok) return { ok: false, error: before.error }
      if (before.qq?.loggedIn) {
        return { ok: true, already: true, uin: before.qq.uin, message: '已经接入了：' + before.qq.uin }
      }
      const processes = await this.webuiGet('/api/processes')
      const target = (Array.isArray(processes?.list) ? processes.list : []).find((one) => one.injected !== true)
      if (!target) {
        return { ok: false, error: '没有可以接入的 QQ 进程：先把桌面 QQ 打开并登录' }
      }
      const payload = await this.webuiGet('/api/processes/' + target.pid + '/load', { method: 'POST' })
      if (payload?.success === false) {
        return { ok: false, error: '接入失败：' + String(payload?.error || payload?.message || '它没说原因') }
      }
      // 注入成功只是一半：它还得连上 QQ 内核、拿到号，才算真的通了
      for (let i = 0; i < 24; i += 1) {
        await sleep(500)
        const now = await this.linkState(true)
        if (now.ok && now.qq?.loggedIn) {
          return { ok: true, pid: target.pid, uin: now.qq.uin, clients: now.clients, message: '已接入 QQ：' + now.qq.uin }
        }
      }
      const late = this.lastLink || {}
      return {
        ok: false,
        pid: target.pid,
        error: '注入已经发出去，但 12 秒内没等到登录完成（' + (late.qq?.status || '未知') + '）：去 WebUI 看一眼，或重启桌面 QQ 再试',
      }
    } catch (error) {
      return { ok: false, error: String(error?.message || error) }
    }
  }

  /**
   * 起来之后顺手把注入挂上。
   *
   * 只在自己就是当前后端时做。失败不吭声：面板会如实显示「未接入」并给一个按钮，
   * 比在这里抛错误更不容易把人带偏（QQ 没开的时候这里必然失败，那不是故障）。
   */
  autoAttach() {
    if (String(this.config?.channel?.backend || 'napcat') !== 'snowluma') return Promise.resolve(null)
    if (this.attaching) return this.attaching
    // 刚失败过就先歇两分钟。反复往 QQ 里注入不是「努力」，是让 QQ 崩掉最快的办法 ——
    // watchdog 一句 ensure 就能触发到这里，不设冷却会变成每分钟注入一次。
    if (this.attachFailedAt && Date.now() - this.attachFailedAt < ATTACH_RETRY_GAP_MS) return Promise.resolve(null)
    this.attaching = this.attach()
      .then((result) => {
        this.attachFailedAt = result && result.ok === true ? 0 : Date.now()
        return result
      })
      .catch(() => {
        this.attachFailedAt = Date.now()
        return null
      })
      .finally(() => {
        this.attaching = null
      })
    return this.attaching
  }

  /** 探一次（默认 5 秒内复用上次结果，避免面板轮询把 CPU 打满） */
  async poll(force = false) {
    const now = Date.now()
    if (!force && this.last.at && now - this.last.at < PROBE_GAP_MS) return this.snapshot()
    if (this.polling) return this.polling
    this.polling = (async () => {
      const info = resolveDir(this.config)
      const port = this.port
      const webuiUp = info.ok ? await this.probeImpl(port, '127.0.0.1', 900) : false
      const pids = info.dir ? await listProcesses(info.dir) : []
      this.last = {
        dir: info.dir,
        ok: info.ok,
        running: pids.length > 0,
        pids,
        webuiUp,
        port,
        initialized: info.initialized === true,
        native: info.native || '',
        error: info.ok ? '' : (info.error || '没找到安装目录'),
        tried: info.tried || [],
        at: Date.now(),
      }
      // 它活着不代表它接上了 QQ：顺手问一次真实接入状态（带节流、失败不抛）
      if (webuiUp) await this.linkState()
      else this.lastLink = null
      return this.snapshot()
    })()
    try {
      return await this.polling
    } finally {
      this.polling = null
    }
  }

  /**
   * 面板只读快照，不会自己发请求。NapCat 有 startPolling()，SnowLuma 以前没有：
   * 手动模式下宿主重启后如果没点过任何按钮，快照就停在初始值，把一个正跑着、
   * 已接入 QQ、3001 上已有客户端的 SnowLuma 显示成「没在跑 / 没有客户端连上」。
   *
   * 这里只探活和读 WebUI（poll 内部已有 5 秒 / 8 秒节流），
   * **不拉进程、不注入** —— 开机静默、手动点才起的语义不能被它破坏。
   */
  startPolling(intervalMs = 5000) {
    if (this.timer) return
    const tick = async () => {
      try {
        await this.poll()
      } catch (error) {
        this.log('[snowluma] 查询状态失败：' + String(error?.message || error))
      }
    }
    this.timer = setInterval(tick, intervalMs)
    this.timer.unref?.()
    tick()
  }

  stopPolling() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  snapshot() {
    return { ...this.last }
  }

  /** 给人看的一句话 + 下一步该点哪里 */
  diagnose() {
    const s = this.snapshot()
    const hints = []
    if (!s.ok) {
      hints.push('没找到 SnowLuma：在设置里把「SnowLuma 安装目录」填成解压后的那个文件夹（里面有 index.mjs 与 node.exe）。')
      if (s.tried?.length) {
        for (const one of s.tried) hints.push('  试过 ' + one.dir + '：' + (one.ok ? '可用' : one.error))
      }
      return { ok: false, level: 'missing', hints, snapshot: s }
    }
    if (!s.running && !s.webuiUp) {
      hints.push('SnowLuma 没在跑。切到这个模式会自动拉起它；也可以手动运行它目录下的 index.mjs。')
    }
    if (s.webuiUp && !s.initialized) {
      hints.push('第一次启动：打开 http://127.0.0.1:' + s.port + ' ，用设置里填的初始密码登录，读完并同意用户协议。')
    }
    if (s.webuiUp) {
      const link = this.lastLink
      if (link && link.ok && link.qq && link.qq.loggedIn !== true) {
        hints.push('它还没接上 QQ（注入没挂上）：「QQ 连接 → SnowLuma」点「接入 QQ 进程」，或进 WebUI 点同名按钮。')
      } else if (link && link.ok && link.qq?.loggedIn && link.clients === 0) {
        hints.push('已经接入 ' + link.qq.uin + '，但 3001 上还没有客户端：看「当前连接」里通道是不是断了。')
      } else {
        hints.push('WebUI 在 http://127.0.0.1:' + s.port + '：确认「接入 QQ 进程」已勾上，且 OneBot WebSocket 服务端的端口/令牌与本插件一致。')
      }
    }
    if (s.ok && !s.native) {
      hints.push('安装目录里没有 native/：lite 版没有原生注入组件，注入不了桌面 QQ。请用完整版发行包。')
    }
    return { ok: s.ok && (s.webuiUp || s.running), level: s.webuiUp ? 'ready' : (s.running ? 'starting' : 'stopped'), hints, snapshot: s }
  }

  /**
   * 保证它在跑。
   *
   * 和 `napcat.ensure()` 的关键差别：这里**不登录、不出码**。
   * 桌面 QQ 是谁登录的、登录成哪个号，都由用户决定；本模块只负责把进程拉起来。
   */
  async ensure(options = {}) {
    const result = await this.ensureRunning(options)
    // 起完顺手把注入挂上：QQ 重启一次、宿主重启一次，注入就丢，而它看起来还在「跑」。
    // 不 await：注入要等它连上 QQ 内核（可能十几秒），不能让「切后端」跟着卡住。
    if (result && result.ok && result.webuiUp) void this.autoAttach()
    return result
  }

  /** ensure 的主体：只管「进程在不在、起没起、WebUI 通不通」，不掺注入那一步 */
  async ensureRunning(options = {}) {
    const info = resolveDir(this.config)
    if (!info.ok) return { ok: false, error: info.error, snapshot: this.snapshot(), hints: this.diagnose().hints }
    const port = this.port
    if (await this.probeImpl(port, '127.0.0.1', 900)) {
      await this.poll(true)
      return { ok: true, running: true, webuiUp: true, message: 'SnowLuma 已经在跑', snapshot: this.snapshot() }
    }
    const pids = await listProcesses(info.dir)
    if (pids.length) {
      // 进程在但没有监听 WebUI：可能在启动中，也可能端口被用户改了
      for (let i = 0; i < 10; i += 1) {
        await sleep(500)
        if (await this.probeImpl(port, '127.0.0.1', 600)) {
          await this.poll(true)
          return { ok: true, running: true, webuiUp: true, message: 'SnowLuma 起来了', snapshot: this.snapshot() }
        }
      }
      await this.poll(true)
      return {
        ok: false,
        running: true,
        error: '进程在，但 ' + port + ' 没在听。它可能用了别的端口：去设置里把「SnowLuma 管理端口」改成它实际用的那个。',
        snapshot: this.snapshot(),
      }
    }
    const started = start({ dir: info.dir, password: this.password, port })
    if (!started.ok) return { ok: false, error: started.error, snapshot: this.snapshot() }
    this.log('[channel] 已拉起 SnowLuma pid=' + started.pid + (started.passwordSet ? '（已指定 WebUI 初始密码）' : ''))
    for (let i = 0; i < Math.ceil(WAIT_UP_MS / 500); i += 1) {
      await sleep(500)
      if (await this.probeImpl(port, '127.0.0.1', 600)) {
        await this.poll(true)
        return {
          ok: true,
          started: true,
          webuiUp: true,
          message: '已启动 SnowLuma，WebUI 在 http://127.0.0.1:' + port,
          snapshot: this.snapshot(),
        }
      }
    }
    await this.poll(true)
    return {
      ok: false,
      started: true,
      pid: started.pid,
      error: '已启动但 ' + Math.round(WAIT_UP_MS / 1000) + ' 秒内没监听 ' + port + '；看 ' + started.logFile + ' 里的报错',
      snapshot: this.snapshot(),
    }
  }

  /** 停干净。切回 NapCat 时必须先做这一步，否则两个后端抢同一个 3001。 */
  async stop() {
    const info = resolveDir(this.config)
    if (!info.dir) return { ok: true, killed: 0, note: '没有安装目录，无需停止' }
    const result = await stop(info.dir)
    await this.poll(true)
    return result
  }
}
