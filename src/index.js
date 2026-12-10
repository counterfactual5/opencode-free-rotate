import fs from "fs"
import os from "os"
import path from "path"

// 极简免费轮换：免费池不再写死在配置里，运行时从 OpenCode 模型目录（ctx.model.list()）过滤。
// 保留：视觉过滤、上下文过滤、会话粘性、失败冷却 + 换模型、gzip 请求体解压。
// Responses 全量请求（input）同样计入视觉/上下文过滤；状态性请求
// （previous_response_id/conversation）一律显式短路：插件无法确认原始连接，
// 历史不可重建，绝不删 ID 发 delta，也绝不转发给未经确认的上游。
// 可选配置：项目 .opencode/free-rotate.json 或 ~/.config/opencode/free-rotate.json，
// 只读 autoModelID / shortCooldownMs / freeLimitCooldownMs / retryDelayMs /
// contextReserve / catalogTtlMs / explore / prefer / exclude / unavailableCooldownMs；
// tiers 等旧字段忽略。

const DEFAULTS = {
  autoModelID: "free-rotate",
  shortCooldownMs: 5 * 60_000,
  freeLimitCooldownMs: 60 * 60_000,
  retryDelayMs: 300,
  contextReserve: 32_000,
  catalogTtlMs: 60_000,
  explore: 0.1,
  prefer: [],
  exclude: [],
  unavailableCooldownMs: 30 * 60_000,
}

// 只有有证据支持的错误文本才被当作模型级故障：不从泛化状态码或
// 未文档化错误码推断；只对明确的 "Model is unavailable" 消息生效。
export function classifyProviderError(value) {
  if (typeof value === "string") {
    try {
      return classifyProviderError(JSON.parse(value))
    } catch {}
    return /^(?:Upstream request failed:\s*)?Model is unavailable[.!]?$/i.test(value.trim())
      ? "model-unavailable"
      : "unknown"
  }
  if (!value || typeof value !== "object") return "unknown"
  for (const message of [value.error?.message, value.message]) {
    if (typeof message === "string" && classifyProviderError(message) === "model-unavailable") {
      return "model-unavailable"
    }
  }
  return "unknown"
}

// 粗略 token 估算：中日韩字符约 1.5 字符/token，其余约 4 字符/token。
export function countTokens(text) {
  if (!text) return 0
  let cjk = 0
  for (const ch of text) {
    const c = ch.codePointAt(0)
    if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff)) cjk++
  }
  return Math.ceil(cjk / 1.5 + (text.length - cjk) / 4)
}

// 图片/附件按真实数量级估算：3000 字符（约 750 token）远低于实际值，会把
// 大图请求放过小上下文窗口。取保守上限，宁可提前过滤也不超限。
const IMAGE_TOKEN_ESTIMATE = 4_000
const IMAGE_INPUT_TYPES = new Set(["image", "image_url", "input_image", "input_image_url"])
const TEXT_INPUT_TYPES = new Set(["text", "input_text", "output_text", "tool_call", "tool_result"])

const partMime = (part) =>
  String(part?.mime ?? part?.mime_type ?? part?.mimeType ?? part?.media_type ?? part?.mediaType ?? "").toLowerCase()

const partIsImage = (part) => {
  const type = String(part?.type ?? "").toLowerCase()
  if (IMAGE_INPUT_TYPES.has(type)) return true
  if (part?.image_url || part?.input_image) return true
  return partMime(part).startsWith("image/")
}

// 无法确认是纯文本的附件一律按需要视觉/多模态处理（fail closed）：
// - type:"file" + image/* 或未知 mime；
// - 音频/视频/文件引用等已知二进制字段；
// - 未知 type 但带附件载荷。
const partNeedsVision = (part) => {
  if (partIsImage(part)) return true
  const type = String(part?.type ?? "").toLowerCase()
  const mime = partMime(part)
  if (mime && !mime.startsWith("text/")) return true
  // 文件/附件：只有明确 text/* 才当作纯文本，其余（含 mime 缺失）按需要视觉处理。
  if (type === "file" || type === "attachment" || type === "input_file") return !mime.startsWith("text/")
  if (part?.input_audio || part?.audio || part?.input_video || part?.video) return true
  if (part?.file || part?.file_id || part?.fileId) return true
  if (type && !TEXT_INPUT_TYPES.has(type) && (part?.url || part?.data || part?.filename || part?.name)) return true
  return false
}

export function estimateTokens(messages) {
  let text = ""
  let attachmentTokens = 0
  for (const msg of messages ?? []) {
    const parts = Array.isArray(msg?.content) ? msg.content : typeof msg?.content === "string" ? [{ type: "text", text: msg.content }] : []
    for (const p of parts) {
      if (typeof p === "string") text += p
      else if (p && typeof p === "object") {
        if (typeof p.text === "string") text += p.text
        if (partNeedsVision(p)) attachmentTokens += IMAGE_TOKEN_ESTIMATE
      }
    }
    if (typeof msg?.tool_calls === "string") text += msg.tool_calls
  }
  return countTokens(text) + attachmentTokens
}

const messageHasImage = (messages) => {
  if (!Array.isArray(messages)) return false
  for (const msg of messages) {
    const parts = Array.isArray(msg.content) ? msg.content : typeof msg.content === "string" ? [msg.content] : []
    for (const p of parts) {
      if (p && typeof p === "object" && partNeedsVision(p)) return true
    }
  }
  return false
}

// Responses 请求（OpenAIResponses.fromRequest）：{input[], previous_response_id?}，
// 不是 Chat 的 {messages[]}。input 项可为 message（content[]）、裸 content part、
// function_call / function_call_output / reasoning 等；统一展开 part 后复用同一套
// partNeedsVision / estimateTokens，避免两套口径漂移。
const responseParts = (input) => {
  const parts = []
  if (typeof input === "string") {
    parts.push({ type: "input_text", text: input })
    return parts
  }
  if (!Array.isArray(input)) return parts
  for (const item of input) {
    if (typeof item === "string") {
      parts.push({ type: "input_text", text: item })
      continue
    }
    if (!item || typeof item !== "object") continue
    if (Array.isArray(item.content)) {
      for (const p of item.content) parts.push(typeof p === "string" ? { type: "input_text", text: p } : p)
    } else if (typeof item.content === "string") {
      parts.push({ type: "input_text", text: item.content })
    } else if (Array.isArray(item.output)) {
      for (const p of item.output) parts.push(typeof p === "string" ? { type: "output_text", text: p } : p)
    } else if (typeof item.output === "string") {
      parts.push({ type: "output_text", text: item.output })
    } else if (typeof item.arguments === "string") {
      // function_call 的 arguments 是 JSON 字符串参数，也要计入上下文。
      parts.push({ type: "tool_call", text: item.arguments })
    } else if (typeof item.text === "string" || item.type) {
      // 裸 content part（{type:"input_text"|"input_image", ...}）或 reasoning 项。
      parts.push(item)
    }
    if (typeof item.summary === "string") parts.push({ type: "reasoning", text: item.summary })
  }
  return parts
}

export function estimateResponsesTokens(input) {
  let text = ""
  let attachmentTokens = 0
  for (const p of responseParts(input)) {
    if (typeof p === "string") text += p
    else if (p && typeof p === "object") {
      if (typeof p.text === "string") text += p.text
      if (partNeedsVision(p)) attachmentTokens += IMAGE_TOKEN_ESTIMATE
    }
  }
  return countTokens(text) + attachmentTokens
}

const responsesHasImage = (input) => responseParts(input).some((p) => p && typeof p === "object" && partNeedsVision(p))

// 状态性 Responses 请求（previous_response_id / conversation）一律显式短路：
// 插件无法确认该状态串由哪条原始连接、哪个模型签发，历史也无法从 delta 重建。
// 因此不做任何签发绑定（不读响应体、不记 issued），直接合成 400 短路。
// 合成响应带标记头，http.response 入口先行排除，避免它流经归因链污染
// 同 session/kind 的在途 pending（误冷却）。不能改用 throw：宿主 trigger 无 catch。
const BLOCKED_HEADER = "x-free-rotate-blocked"
const BLOCKED_CODE = "free_rotate_continuation_blocked"
const isSyntheticBlocked = (res) => {
  try {
    return !!res?.headers?.get?.(BLOCKED_HEADER)
  } catch {
    return false
  }
}
const blockedResponse = () =>
  new Response(
    JSON.stringify({
      error: {
        message:
          "free-rotate: stateful Responses requests (previous_response_id/conversation) are not forwarded: the issuing connection cannot be verified and history cannot be reconstructed from the delta.",
        type: "invalid_request_error",
        code: BLOCKED_CODE,
      },
    }),
    { status: 400, headers: { "content-type": "application/json", [BLOCKED_HEADER]: "responses-continuation" } },
  )

// 状态性游标：previous_response_id（非空字符串）或 conversation（非空）。
const statefulCursor = (body) => {
  if (typeof body?.previous_response_id === "string" && body.previous_response_id) return "previous_response_id"
  if (body?.conversation !== undefined && body?.conversation !== null && body?.conversation !== "") return "conversation"
  return null
}

const nextUtcMidnight = (t = Date.now()) => {
  const d = new Date(t)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
}

function parseRetryAfter(value) {
  if (!value) return undefined
  const secs = Number(value)
  if (Number.isFinite(secs) && secs > 0) return Date.now() + secs * 1000
  const at = Date.parse(value)
  return Number.isFinite(at) && at > Date.now() ? at : undefined
}

// 重试事件里的 Retry-After 可能是数字、字符串、headers 对象或普通对象。
function errorRetryAfter(error) {
  if (!error) return undefined
  const direct = error.retryAfter ?? error.retry_after
  if (direct !== undefined && direct !== null) return parseRetryAfter(direct)
  const headers = error.headers
  if (!headers) return undefined
  if (typeof headers.get === "function") return parseRetryAfter(headers.get("retry-after"))
  if (typeof headers["retry-after"] !== "undefined") return parseRetryAfter(headers["retry-after"])
  return undefined
}

// ---- 卫生层：冷却跨重启持久化 + 会话内存清理 ----
// 单独文件，绝不触碰用户既有的 free-rotate.state.json。
const COOLDOWN_FILE = "free-rotate.cooldowns.json"
const COOLDOWN_REFRESH_MS = 5_000
const MAX_COOLDOWN_ENTRIES = 200
const PENDING_TTL_MS = 60 * 60_000 // 超过 1 小时仍无响应的请求视为已死
const PENDING_OK_TTL_MS = 5 * 60_000 // 成功响应后留一小段窗口，供流内错误触发 retry 冷却
const STICKY_TTL_MS = 6 * 60 * 60_000
const ASSIGNED_TTL_MS = 24 * 60 * 60_000
const MAX_TRACKED_SESSIONS = 2_000

const isObject = (v) => v && typeof v === "object" && !Array.isArray(v)

// XDG 目录必须是绝对路径；相对值按规范忽略，避免把状态写进当前工作目录。
export function resolveXdg(value, fallback) {
  return typeof value === "string" && path.isAbsolute(value) ? value : fallback
}

// 日志脱敏：错误信息可能带出 Authorization/key/token，写盘前统一替换并截断。
export function redactSecrets(value) {
  return String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(/\b(api[_-]?key|token|secret|password|authorization)(\s*[=:]\s*)[^\s,;"']+/gi, "$1$2[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .slice(0, 500)
}

// 读取持久化冷却，丢弃过期/损坏项，按到期时间保留最近的若干条。永不抛错。
export function readCooldowns(file, now = Date.now()) {
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return new Map()
  }
  const src = isObject(raw?.cooldowns) ? raw.cooldowns : isObject(raw) ? raw : {}
  const live = []
  for (const [model, rec] of Object.entries(src)) {
    const until = typeof rec === "number" ? rec : Number(rec?.until)
    if (!Number.isFinite(until) || until <= now) continue // 过期项直接丢掉
    live.push([model, { until, reason: typeof rec?.reason === "string" ? rec.reason : "persisted" }])
  }
  live.sort((a, b) => b[1].until - a[1].until)
  return new Map(live.slice(0, MAX_COOLDOWN_ENTRIES))
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

// 多进程（Warp / 多窗口）共享冷却文件：用目录锁把 read→merge→rename 串行化，
// 避免两个进程交错读旧值导致丢条目。抢不到锁时限时等待，超时后降级为原来的
// 尽力合并（不比旧实现更差），过期锁按 mtime 清理以防崩溃残留。
const LOCK_TRIES = 20
const LOCK_WAIT_MS = 2
const LOCK_STALE_MS = 2_000
const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {}
}
function acquireDirLock(dir) {
  for (let i = 0; i < LOCK_TRIES; i++) {
    try {
      fs.mkdirSync(dir)
      return true
    } catch (e) {
      if (e?.code !== "EEXIST") return false
    }
    try {
      if (Date.now() - fs.statSync(dir).mtimeMs > LOCK_STALE_MS) {
        fs.rmdirSync(dir)
        continue
      }
    } catch {}
    sleepSync(LOCK_WAIT_MS)
  }
  return false
}

// 先读后合并再原子 rename：多进程各自只追加/延长自己的条目，不会清空别人的冷却。
export function writeCooldown(file, model, until, reason, now = Date.now()) {
  const lock = `${file}.lock`
  const locked = (() => {
    try {
      return acquireDirLock(lock)
    } catch {
      return false
    }
  })()
  try {
    const merged = readCooldowns(file, now)
    const prev = merged.get(model)
    if (!prev || prev.until < until) merged.set(model, { until, reason })
    const entries = [...merged.entries()].sort((a, b) => b[1].until - a[1].until).slice(0, MAX_COOLDOWN_ENTRIES)
    writeJsonAtomic(file, {
      version: 1,
      updatedAt: new Date(now).toISOString(),
      cooldowns: Object.fromEntries(entries),
    })
    return new Map(entries)
  } finally {
    if (locked) {
      try {
        fs.rmdirSync(lock)
      } catch {}
    }
  }
}

// 只清理已完成或明显超时的请求；新近仍进行中的请求保留。
export function sweepMemory({ pending, sticky, assigned }, now = Date.now(), limits = {}) {
  const pendingTtlMs = limits.pendingTtlMs ?? PENDING_TTL_MS
  const pendingOkTtlMs = limits.pendingOkTtlMs ?? PENDING_OK_TTL_MS
  const stickyTtlMs = limits.stickyTtlMs ?? STICKY_TTL_MS
  const assignedTtlMs = limits.assignedTtlMs ?? ASSIGNED_TTL_MS
  const maxSessions = limits.maxSessions ?? MAX_TRACKED_SESSIONS
  for (const [key, value] of pending) {
    const list = Array.isArray(value) ? value : [value]
    const live = list.filter((rec) => {
      const ttl = rec?.ok ? pendingOkTtlMs : pendingTtlMs
      return !(rec?.done || now - (rec?.at ?? 0) > ttl)
    })
    if (live.length) pending.set(key, live)
    else pending.delete(key)
  }
  for (const [key, rec] of sticky) {
    if (!rec || now - (rec.at ?? 0) > stickyTtlMs) sticky.delete(key)
  }
  for (const [key, at] of assigned) {
    if (now - (at ?? 0) > assignedTtlMs) assigned.delete(key)
  }
  while (sticky.size > maxSessions) sticky.delete(sticky.keys().next().value)
  while (assigned.size > maxSessions) assigned.delete(assigned.keys().next().value)
}

// 只接受 opencode 主目录里的明确零价模型：
// - providerID 必须精确等于 "opencode"（opencode-go 是订阅渠道，自动排除）
// - 价签必须同时给出 input/output/cache.read/cache.write，且全部为 0
// - 任一字段缺失、非数组、空数组或非零都拒绝（绝不当成免费）
export const isFreeModel = (m, autoModelID, exclude) =>
  m?.providerID === "opencode" &&
  typeof m.id === "string" &&
  m.id.length > 0 &&
  m.id !== autoModelID &&
  m.enabled === true &&
  m.status === "active" &&
  !exclude.includes(m.id) &&
  Array.isArray(m.cost) &&
  m.cost.length > 0 &&
  m.cost.every((c) => c?.input === 0 && c?.output === 0 && c?.cache?.read === 0 && c?.cache?.write === 0)

export default {
  id: "local.free-rotate",
  async setup(ctx) {
    const projectDir = path.join(ctx.location.directory, ".opencode")
    const configHome = resolveXdg(process.env.XDG_CONFIG_HOME, path.join(os.homedir(), ".config"))
    const stateHome = resolveXdg(process.env.XDG_STATE_HOME, path.join(os.homedir(), ".local", "state"))
    const globalDir = path.join(configHome, "opencode")
    const projectCfg = path.join(projectDir, "free-rotate.json")
    const cfgFile = [projectCfg, path.join(globalDir, "free-rotate.json")].find((f) => fs.existsSync(f))
    // 日志与冷却始终写 XDG state（缺失时回退 ~/.local/state），绝不写进全局 config，
    // 也不写项目 .opencode，避免被误提交进用户仓库。
    const stateDir = path.join(stateHome, "opencode", "free-rotate")
    const dataDir = stateDir
    const logFile = path.join(dataDir, "free-rotate.log")
    const cooldownFile = path.join(dataDir, COOLDOWN_FILE)
    try {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
      fs.chmodSync(dataDir, 0o700)
      for (const file of [logFile, cooldownFile]) if (fs.existsSync(file)) fs.chmodSync(file, 0o600)
    } catch {}

    let userCfg = {}
    if (cfgFile) {
      try {
        const v = JSON.parse(fs.readFileSync(cfgFile, "utf8"))
        if (v && typeof v === "object" && !Array.isArray(v)) userCfg = v
      } catch {}
    }
    const cfg = {
      autoModelID: userCfg.autoModelID ?? DEFAULTS.autoModelID,
      shortCooldownMs: userCfg.shortCooldownMs ?? DEFAULTS.shortCooldownMs,
      freeLimitCooldownMs: userCfg.freeLimitCooldownMs ?? DEFAULTS.freeLimitCooldownMs,
      retryDelayMs: userCfg.retryDelayMs ?? DEFAULTS.retryDelayMs,
      contextReserve: userCfg.contextReserve ?? DEFAULTS.contextReserve,
      catalogTtlMs: userCfg.catalogTtlMs ?? DEFAULTS.catalogTtlMs,
      explore: userCfg.explore ?? DEFAULTS.explore,
      prefer: Array.isArray(userCfg.prefer) ? userCfg.prefer : DEFAULTS.prefer,
      exclude: Array.isArray(userCfg.exclude) ? userCfg.exclude : DEFAULTS.exclude,
      unavailableCooldownMs: typeof userCfg.unavailableCooldownMs === "number" &&
        Number.isFinite(userCfg.unavailableCooldownMs) &&
        userCfg.unavailableCooldownMs > 0
        ? userCfg.unavailableCooldownMs
        : DEFAULTS.unavailableCooldownMs,
    }

    const log = (msg) => {
      try {
        // 日志不含请求体、请求头、session ID 或用户配置值；错误信息先脱敏。
        fs.appendFileSync(logFile, `${new Date().toISOString()} pid=${process.pid} ${redactSecrets(msg)}\n`, { mode: 0o600 })
      } catch {}
    }

    // Register an opt-in alias only when the provider is available; never alter the default.
    if (typeof ctx.model?.transform === "function") {
      let skipped = null
      try {
        await ctx.model.transform((editor) => {
          if (!editor.provider.get("opencode")) {
            skipped = "provider-unavailable"
            return
          }
          // 绝不把零价虚拟别名覆盖到已存在的真实模型上：否则 hook 失效时可能按真实价计费。
          if (editor.get("opencode", cfg.autoModelID)) {
            skipped = "existing-model"
            return
          }
          editor.update("opencode", cfg.autoModelID, (model) => {
            // 写全 Model.Info 必填字段；价签显式列出全部已知计价字段，避免缺失被当成免费。
            model.id = cfg.autoModelID
            model.modelID = cfg.autoModelID
            model.providerID = "opencode"
            model.name = "Free Rotate"
            model.type = "chat"
            model.capabilities = { tools: true, input: ["text", "image"], output: ["text"] }
            model.variants = []
            model.time = { released: 0 }
            model.cost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }]
            model.status = "active"
            model.enabled = true
            // 动态匹配免费池中最大可用上下文和输出上限，不再硬编码 200k
            const freeModelsForLimit = catalog || []
            const maxCtx = freeModelsForLimit.reduce((max, x) => Math.max(max, x.context ?? 0), 0)
            const maxOut = freeModelsForLimit.reduce((max, x) => Math.max(max, x.output ?? 0), 0)
            model.limit = {
              context: maxCtx > 0 ? maxCtx : 1_048_576,
              output: maxOut > 0 ? maxOut : 131_072,
            }
          })
        })
        if (skipped) log(`REGISTER_SKIP ${skipped}`)
        else log(`REGISTER_OK ${cfg.autoModelID}`)
      } catch (e) {
        log(`REGISTER_ERROR ${e?.message ?? e}`)
      }
    }

    // ---- 免费池：运行时从 OpenCode 模型目录过滤，不再依赖每日同步 ----
    let catalog = null
    let catalogAt = 0
    const bustCatalog = () => {
      catalog = null
      catalogAt = 0
    }
    const getFreeModels = async () => {
      if (catalog && Date.now() - catalogAt < cfg.catalogTtlMs) return catalog
      let list
      try {
        const res = await ctx.model.list()
        list = Array.isArray(res) ? res : (res?.data ?? res?.models)
      } catch (e) {
        log(`CATALOG_ERROR ${e?.message ?? e}`)
        // 走到这里说明缓存已过期（新鲜缓存在函数开头就返回了）；未知价格的
        // 陈旧快照不能继续沿用，否则可能把请求发给已收费的模型。
        return []
      }
      if (!Array.isArray(list)) {
        log("CATALOG_ERROR non-array catalog; using no model")
        return []
      }
      catalog = list
        .filter((m) => isFreeModel(m, cfg.autoModelID, cfg.exclude))
        .map((m) => ({
          id: m.id,
          context: Number(m.limit?.context) > 0 ? Number(m.limit.context) : null,
          output: Number(m.limit?.output) > 0 ? Number(m.limit.output) : null,
          // 只有明确声明 image 输入才算 vision；pdf/video/attachment 不能替代。
          vision: (Array.isArray(m.capabilities?.input) ? m.capabilities.input : []).some((t) => {
            const v = String(t).toLowerCase()
            return v === "image" || v.startsWith("image/")
          }),
        }))
      catalogAt = Date.now()
      log(`CATALOG free=${catalog.length} [${catalog.map((m) => m.id).join(",")}]`)
      return catalog
    }

    // 目录变更时失效缓存；订阅失败则退回 TTL。
    let controller
    try {
      controller = new AbortController()
      void (async () => {
        for await (const _ of ctx.event.subscribe({ types: ["model.updated"], signal: controller.signal })) bustCatalog()
      })().catch(() => {})
    } catch {}

    // ---- 状态：内存中的冷却 / 会话粘性 / 进行中的请求 ----
    // 冷却从独立文件恢复；多进程共享该文件，每次写入前重新读取并合并。
    const cooldown = readCooldowns(cooldownFile)
    let cooldownAt = Date.now()
    const refreshCooldowns = (now) => {
      if (now - cooldownAt < COOLDOWN_REFRESH_MS) return
      cooldownAt = now
      for (const [model, rec] of readCooldowns(cooldownFile, now)) {
        const cur = cooldown.get(model)
        if (!cur || cur.until < rec.until) cooldown.set(model, rec)
      }
      for (const [model, rec] of cooldown) if (!(rec?.until > now)) cooldown.delete(model)
    }
    const sticky = new Map() // sessionID -> { model, at }（仅路由粘性）
    const pending = new Map() // `${sessionID}:${kind}` -> [{ model, reqId, done, ok, at }]
    // 已分配过模型的会话：重试时不探索，确定性选下一个最优
    const assigned = new Map() // sessionID -> 最近一次分配时间

    const pendingKey = (sessionID, kind) => `${sessionID}:${kind ?? "primary"}`
    const eventRequestID = (event) => {
      const id = event?.requestID ?? event?.requestId ?? event?.request_id ?? event?.request?.id
      return typeof id === "string" && id ? id : null
    }
    const removePending = (key, rec) => {
      const list = pending.get(key)
      if (!list) return
      const index = list.indexOf(rec)
      if (index >= 0) list.splice(index, 1)
      if (!list.length) pending.delete(key)
    }
    // 只有拿到可靠请求 id，或该 session/kind 恰好只有一个候选请求时才归因；
    // 多个候选又无关联 id 时保守返回 ambiguous，宁可不冷却也不误伤别的模型。
    // response 只匹配仍在等响应的请求；retry 还可匹配已返回成功头、正在流式
    // 传输中报错的请求（includeOk）。
    const findPending = (event, key, { includeOk = false } = {}) => {
      const list = pending.get(key)
      if (!list?.length) return { rec: null, ambiguous: false }
      const id = eventRequestID(event)
      if (id) {
        const rec = list.find((r) => r.reqId === id && !r.done)
        return { rec: rec ?? null, ambiguous: false }
      }
      const live = list.filter((r) => !r.done && (includeOk || !r.ok))
      if (live.length === 1) return { rec: live[0], ambiguous: false }
      return { rec: null, ambiguous: live.length > 1 }
    }

    const eligible = (m, hasImage, need) => {
      if (hasImage && !m.vision) return false
      // 上下文未知（null/0）不能当作无限窗口放行：无法确认装得下就不选。
      if (need > 0) {
        if (!(Number(m.context) > 0)) return false
        if (m.context < need + cfg.contextReserve) return false
      }
      return true
    }

    const pick = (models, sessionID, hasImage, need) => {
      const now = Date.now()
      const rank = (m) => {
        const i = cfg.prefer.indexOf(m.id)
        return i === -1 ? cfg.prefer.length : i
      }
      const fits = models.filter((m) => eligible(m, hasImage, need))
      const ok = fits
        .filter((m) => !(cooldown.get(m.id)?.until > now))
        .sort((a, b) => rank(a) - rank(b))
      if (ok.length) {
        const stick = sticky.get(sessionID)?.model
        const cur = ok.find((m) => m.id === stick)
        if (cur) {
          sticky.set(sessionID, { model: cur.id, at: now })
          return { ...cur, why: "sticky" }
        }
        const first = !assigned.has(sessionID)
        assigned.set(sessionID, now)
        if (first && cfg.explore > 0 && ok.length > 1 && Math.random() < cfg.explore) {
          return { ...ok[1 + Math.floor(Math.random() * (ok.length - 1))], why: "explore" }
        }
        return { ...ok[0], why: first ? "first" : "retry-best" }
      }
      // 所有能力符合的模型都在冷却中：失败关闭，保持虚拟模型不动，
      // 不把请求发给已知冷却/可能已限流的模型（否则会反复撞墙）。
      return null
    }

    const setCooldown = (model, until, reason) => {
      const now = Date.now()
      cooldown.set(model, { until, reason })
      try {
        for (const [m, rec] of writeCooldown(cooldownFile, model, until, reason, now)) {
          const cur = cooldown.get(m)
          if (!cur || cur.until < rec.until) cooldown.set(m, rec)
        }
        cooldownAt = now
      } catch (e) {
        log(`COOLDOWN_PERSIST_ERROR ${e?.message ?? e}`)
      }
      log(`COOLDOWN ${model} until ${new Date(until).toISOString()} (${reason})`)
    }

    log(
      `loaded: catalog=runtime(ctx.model.list) prefer=${cfg.prefer.length} exclude=${cfg.exclude.length} cooldown={persisted:${cooldown.size}}`,
    )

    await ctx.session.hook(
      "http.request",
      async (event) => {
        let body
        try {
          if (event.request.method !== "POST") return
          // OpenCode 2.4+ 会 gzip 压缩 provider 请求体；先解压再解析。
          const encoding = event.request.headers.get("content-encoding") ?? ""
          let text
          if (/\bgzip\b/i.test(encoding)) {
            const bytes = new Uint8Array(await event.request.clone().arrayBuffer())
            text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text()
          } else {
            text = await event.request.clone().text()
          }
          body = JSON.parse(text)
          if (body?.model !== cfg.autoModelID) return
        } catch (e) {
          log(`REQ_READ_ERROR ${e?.message ?? e}`)
          return
        }

        const req = event.request
        const now = Date.now()
        refreshCooldowns(now)
        sweepMemory({ pending, sticky, assigned }, now)
        const isResponses = Array.isArray(body.input) || typeof body.input === "string" || typeof body.previous_response_id === "string"
        const payloadItems = isResponses ? body.input : body.messages
        const hasImage = isResponses ? responsesHasImage(payloadItems) : messageHasImage(payloadItems)
        const need = isResponses ? estimateResponsesTokens(payloadItems) : estimateTokens(payloadItems)
        // 状态性请求（previous_response_id/conversation）一律显式短路，且必须在
        // 任何选模型之前判定：不调用 pick（无二次选择竞态）、不查粘性、不读响应体
        // 建绑定。插件无法确认该状态串由哪条原始连接签发，历史也无法从 delta
        // 重建；转发给未确认上游或删 ID 发 delta 都不安全。合成 400 经
        // event.response 短路（宿主 prepare 的 http 包装见 TT.response 非空即
        // 跳过真实请求并走 http.response 链）；http.response 入口先行排除标记。
        const cursor = statefulCursor(body)
        if (cursor) {
          log(`RESP_STATEFUL_BLOCKED kind=${event.kind} cursor=${cursor} img=${hasImage} need=${need}`)
          try {
            event.response = blockedResponse()
          } catch (e) {
            log(`RESP_CONTINUATION_FAIL ${e?.message ?? e}`)
          }
          return
        }
        const models = await getFreeModels()
        const choice = pick(models, event.sessionID, hasImage, need)
        if (!choice) {
          log(`NO_MODEL kind=${event.kind} img=${hasImage} need=${need} free=${models.length}; leaving virtual model untouched`)
          return
        }

        body.model = choice.id
        for (const k of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
          if (choice.output && typeof body[k] === "number" && body[k] > choice.output) body[k] = choice.output
        }
        // stream_options.include_usage 是 Chat Completions 专属字段：
        // Responses 请求没有该语义（宿主 Responses builder 从不发），注入会变成
        // 未知字段。只给 Chat 形状补；Responses 保持原样。
        if (!isResponses && body.stream && !body.stream_options) body.stream_options = { include_usage: true }

        const headers = new Headers(req.headers)
        headers.delete("content-length")
        headers.delete("content-encoding") // 重写后的 body 是未压缩 JSON
        event.request = new Request(req.url, { method: req.method, headers, body: JSON.stringify(body), signal: req.signal })

        const key = pendingKey(event.sessionID, event.kind)
        // 新请求开始时丢弃上一轮已成功、仅用于流内 retry 的窗口记录，避免它们
        // 越积越多导致后续失败无法归因。
        const list = (pending.get(key) ?? []).filter((r) => !r.done && !r.ok)
        list.push({
          model: choice.id,
          reqId: eventRequestID(event),
          done: false,
          ok: false,
          at: Date.now(),
        })
        pending.set(key, list)
        sticky.set(event.sessionID, { model: choice.id, at: Date.now() })
        log(`REQ kind=${event.kind} img=${hasImage} need=${need} -> ${choice.id} (${choice.why})`)
      },
      { providerID: "opencode" },
    )

    await ctx.session.hook(
      "http.response",
      async (event) => {
        // 第一行排除合成短路响应：它不是上游结果，不得冷却/归因任何在途请求，
        // 尤其同 session 并发时会被 findPending 误匹配到别的 pending。
        if (isSyntheticBlocked(event.response)) {
          log(`RESPONSE_SYNTHETIC_IGNORED kind=${event.kind}; blocked continuation not attributed`)
          return
        }
        const key = pendingKey(event.sessionID, event.kind)
        const { rec, ambiguous } = findPending(event, key)
        if (!rec) {
          if (ambiguous) {
            // 无法判断这是哪个在途请求的响应：不冷却任何模型；只移除已完成的
            // 记录，保留仍在途的，让后续失败仍可归因。
            const live = (pending.get(key) ?? []).filter((r) => !r.done)
            if (live.length) pending.set(key, live)
            else pending.delete(key)
            log(`RESPONSE_AMBIGUOUS kind=${event.kind}; multiple in-flight requests, not cooling any model`)
          }
          return
        }
        const res = event.response
        if (res.ok) {
          rec.ok = true
          rec.at = Date.now()
          // 不读响应体：流式响应在此不得被 clone().text() 阻塞或无界缓冲。
          // 保留一小段成功窗口：流内错误仍会走 retry hook 记录冷却；随后由 sweep 释放。
          return
        }
        // retry 可能已先消费该记录（先到的 retry 不再重复处理响应）。
        if (rec.done) return
        rec.done = true
        removePending(key, rec)
        let message = ""
        if (res.status === 429 || res.status === 400) {
          try {
            message = await res.clone().text()
          } catch {}
        }
        const retryAfter = parseRetryAfter(res.headers.get("retry-after"))
        if (res.status === 429) {
          const freeLimit = /FreeUsageLimit/i.test(message)
          const until = freeLimit ? (retryAfter ?? nextUtcMidnight()) : (retryAfter ?? Date.now() + cfg.shortCooldownMs)
          setCooldown(rec.model, until, freeLimit ? "FreeUsageLimit" : "http-429")
        } else if (res.status === 400 && classifyProviderError(message) === "model-unavailable") {
          // 上游明确该模型不可用：隔离一段时间，并保留归因给 retry，以便有限重试
          // 到下一个免费模型；普通 400 不冷却也不重试。
          setCooldown(rec.model, Date.now() + cfg.unavailableCooldownMs, "model-unavailable")
          rec.done = false
          rec.ok = true
          rec.unavailable = true
          const list = pending.get(key) ?? []
          list.push(rec)
          pending.set(key, list)
        } else if (res.status >= 500) {
          setCooldown(rec.model, Date.now() + cfg.shortCooldownMs, `http-${res.status}`)
        } else {
          // 4xx（含 400/404/422）通常是请求本身或模型不可用，不是额度问题：
          // 冷却/轮换只会污染整个免费池，下一次仍会撞同一个错误。
          log(`RESPONSE_IGNORED status=${res.status} model=${rec.model}; not cooling`)
        }
        // 只有粘性仍指向失败的模型时才清除，避免抹掉后到请求的新粘性。
        if (sticky.get(event.sessionID)?.model === rec.model) sticky.delete(event.sessionID)
      },
      { providerID: "opencode" },
    )

    await ctx.session.hook(
      "retry",
      (event) => {
        if (event.model.providerID !== "opencode" || event.model.id !== cfg.autoModelID) return
        const e = event.error
        const status = e.status ?? 0
        const key = pendingKey(event.sessionID, event.kind)
        const { rec, ambiguous } = findPending(event, key, { includeOk: true })
        if (!rec && ambiguous) pending.delete(key)
        // 响应钩子可能已将可归因的模型标为不可用并冷却；retry 先于响应到达时，
        // 仅凭通用错误文本无法判定，这里再读取响应钩子已记录的不可用标记。
        const unavailable = status === 400 && !!rec && (classifyProviderError(e.message) === "model-unavailable" || rec?.unavailable)
        if (rec && !rec.done) {
          rec.done = true
          removePending(key, rec)
          if (status === 429) {
            const until = errorRetryAfter(e) ?? Date.now() + cfg.freeLimitCooldownMs
            setCooldown(rec.model, until, "rate-limit")
          } else if (status >= 500) {
            setCooldown(rec.model, Date.now() + cfg.shortCooldownMs, `retry-${e.type ?? status}`)
          } else if (unavailable && !rec.unavailable) {
            setCooldown(rec.model, Date.now() + cfg.unavailableCooldownMs, "model-unavailable")
          }
          // 4xx 客户端错误不冷却模型：换模型也修不好坏请求，只会逐次污染整个池。
        }
        // 只有粘性仍指向失败模型时才清除；无可靠归因或多个在途请求时保守不动。
        if (rec && sticky.get(event.sessionID)?.model === rec.model) sticky.delete(event.sessionID)
        // 429/5xx 可重试；408 给一次重试但同 attempt 不再无限重试（上游自身有上限）；
        // 不可恢复 4xx（400/404/422/401/403）不盲目轮换。
        const typeRetryable = /rate-limit|quota|internal|transport|timeout|overloaded|unavailable/i.test(e.type ?? "")
        const retryable = status === 429 || status >= 500 || (status < 400 && typeRetryable)
        const status408 = status === 408
        log(`RETRY attempt=${event.attempt} model=${rec?.model ?? "?"} type=${e.type} status=${e.status ?? "-"}${status408 ? " (408 single retry)" : ""}${ambiguous ? " (ambiguous)" : ""}`)
        if (status408) {
          // 408 只重试一次：给短冷却既避免无限重试，又不会把模型长期逐出池子。
          if (rec) setCooldown(rec.model, Date.now() + cfg.shortCooldownMs, "request-timeout")
          event.decision = { retry: true, delay: cfg.retryDelayMs }
        } else if (retryable || (unavailable && Number.isInteger(event.attempt) && event.attempt <= (catalog?.length ?? 0))) {
          event.decision = { retry: true, delay: cfg.retryDelayMs }
        }
      },
      { providerID: "opencode" },
    )

    return () => {
      try {
        controller?.abort()
      } catch {}
    }
  },
}
