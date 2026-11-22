/**
 * channel —— 通道层门面。
 *
 * 外界只认这个文件：谁要连 QQ、谁要发消息、谁要补历史，都从这里拿。
 * 里面几个子模块各自只管一件事：
 *   onebot   协议（连、断、事件翻译、发动作）
 *   backends 后端选择（现在连 NapCat 还是 SnowLuma，该用哪一份令牌）
 *   napcat   协议端 NapCat 的进程与登录（启动、阶段、重试、探活）
 *   snowluma 注入端 SnowLuma 的进程（起、停、探活；它不登录，只借桌面 QQ 的会话）
 *   backfill 掉线补回（按时间窗把漏掉的消息补进事件流）
 *
 * 为什么 backends 和 napcat/snowluma 要分开：
 *   「选哪个」是纯逻辑（能离线测），「起停进程」要碰系统。混在一起的后果是
 *   想测选择逻辑也得去启动进程，最后就没人测了。
 *
 * 这一层**不知道什么叫「回话」**：它只把 raw 递出去、把 send 发出去。
 * 判断与措辞都在上层（turn / voice），所以这里没有一句提示词、没有一条人话。
 */

export * from './onebot.mjs'
export * from './backends.mjs'
export * from './napcat.mjs'
export * from './snowluma.mjs'
export * from './backfill.mjs'
