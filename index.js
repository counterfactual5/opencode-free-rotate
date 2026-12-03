import fs from "fs"
import os from "os"
import path from "path"

// 极简免费轮换：免费池不再写死在配置里，运行时从 OpenCode 模型目录（ctx.model.list()）过滤。
// 保留：视觉过滤、上下文过滤、会话粘性、失败冷却 + 换模型、gzip 请求体解压。
// 可选配置：项目 .opencode/free-rotate.json 或 ~/.config/opencode/free-rotate.json，
// 只读 autoModelID / shortCooldownMs / freeLimitCooldownMs / retryDelayMs /
// contextReserve / catalogTtlMs / explore / prefer / exclude；tiers 等旧字段忽略。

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

export function estimateTokens(messages) {
  let text = ""
  for (const msg of messages ?? []) {
    const parts = Array.isArray(msg?.content) ? msg.content : typeof msg?.content === "string" ? [{ type: "text", text: msg.content }] : []
    for (const p of parts) {
      if (typeof p === "string") text += p
      else if (p && typeof p === "object") {
        if (typeof p.text === "string") text += p.text
        if (p.type === "image_url" || p.type === "image") text += "x".repeat(3000)
      }
    }
    if (typeof msg?.tool_calls === "string") text += msg.tool_calls
  }
  return countTokens(text)
}

const messageHasImage = (messages) => {
  if (!Array.isArray(messages)) return false
  for (const msg of messages) {
    const parts = Array.isArray(msg.content) ? msg.content : typeof msg.content === "string" ? [msg.content] : []
    for (const p of parts) {
      if (p && typeof p === "object") {
        if (p.type === "image_url" || p.type === "input_image") return true
        if (p.image_url || p.input_image) return true
      }
    }
  }
  return false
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
  fs.writeFileSync(tmp, JSON.stringify(data))
  fs.renameSync(tmp, file)
}

// 先读后合并再原子 rename：多进程各自只追加/延长自己的条目，不会清空别人的冷却。
export function writeCooldown(file, model, until, reason, now = Date.now()) {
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
}

// 只清理已完成或明显超时的请求；新近仍进行中的请求保留。
export function sweepMemory({ pending, sticky, assigned }, now = Date.now(), limits = {}) {
  const pendingTtlMs = limits.pendingTtlMs ?? PENDING_TTL_MS
  const pendingOkTtlMs = limits.pendingOkTtlMs ?? PENDING_OK_TTL_MS
  const stickyTtlMs = limits.stickyTtlMs ?? STICKY_TTL_MS
  const assignedTtlMs = limits.assignedTtlMs ?? ASSIGNED_TTL_MS
  const maxSessions = limits.maxSessions ?? MAX_TRACKED_SESSIONS
  for (const [key, rec] of pending) {
    const ttl = rec?.ok ? pendingOkTtlMs : pendingTtlMs
    if (rec?.done || now - (rec?.at ?? 0) > ttl) pending.delete(key)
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

const isFree = (m, autoModelID, exclude) =>
  m?.providerID === "opencode" &&
  m.id !== autoModelID &&
  m.enabled !== false &&
  m.status === "active" &&
  !exclude.includes(m.id) &&
  Array.isArray(m.cost) &&
  m.cost.length > 0 &&
  m.cost.every((c) => (c?.input ?? 0) === 0 && (c?.output ?? 0) === 0)

export default {
  id: "local.free-rotate",
  async setup(ctx) {
    const projectDir = path.join(ctx.location.directory, ".opencode")
    const globalDir = path.join(os.homedir(), ".config", "opencode")
    const cfgFile = [path.join(projectDir, "free-rotate.json"), path.join(globalDir, "free-rotate.json")].find((f) =>
      fs.existsSync(f),
    )
    const dataDir = cfgFile ? path.dirname(cfgFile) : globalDir
    const logFile = path.join(dataDir, "free-rotate.log")
    const cooldownFile = path.join(dataDir, COOLDOWN_FILE)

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
    }

    const log = (msg) => {
      try {
        fs.appendFileSync(logFile, `${new Date().toISOString()} pid=${process.pid} ${msg}\n`)
      } catch {}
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
        list = Array.isArray(res) ? res : (res?.data ?? res?.models ?? [])
      } catch (e) {
        log(`CATALOG_ERROR ${e?.message ?? e}`)
        return catalog ?? []
      }
      catalog = list
        .filter((m) => isFree(m, cfg.autoModelID, cfg.exclude))
        .map((m) => ({
          id: m.id,
          context: Number(m.limit?.context) > 0 ? Number(m.limit.context) : null,
          output: Number(m.limit?.output) > 0 ? Number(m.limit.output) : null,
          vision: (m.capabilities?.input ?? []).some((t) => /image|video|pdf|attachment/i.test(String(t))),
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
    const sticky = new Map() // sessionID -> { model, at }
    const pending = new Map() // `${sessionID}:${kind}` -> { model, done, ok, at }
    // 已分配过模型的会话：重试时不探索，确定性选下一个最优
    const assigned = new Map() // sessionID -> 最近一次分配时间

    const eligible = (m, hasImage, need) => {
      if (hasImage && !m.vision) return false
      if (need && m.context && m.context < need + cfg.contextReserve) return false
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
      // 只能在能力符合要求的候选中兜底；没有符合条件的模型时不发送给不兼容的模型。
      const pool = fits.slice()
      pool.sort((a, b) => (cooldown.get(a.id)?.until ?? 0) - (cooldown.get(b.id)?.until ?? 0) || rank(a) - rank(b))
      return pool.length ? { ...pool[0], why: "fallback" } : null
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
      `loaded: auto=opencode/${cfg.autoModelID} catalog=runtime(ctx.model.list) prefer=[${cfg.prefer.join(",")}] exclude=[${cfg.exclude.join(",")}] explore=${cfg.explore} ctx={reserve:${cfg.contextReserve}t} cooldown={short:${cfg.shortCooldownMs}ms freeLimit:${cfg.freeLimitCooldownMs}ms persisted:${cooldown.size}}`,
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
        const hasImage = messageHasImage(body.messages)
        const need = estimateTokens(body.messages)
        const models = await getFreeModels()
        const choice = pick(models, event.sessionID, hasImage, need)
        if (!choice) {
          log(
            `NO_MODEL session=${event.sessionID} kind=${event.kind} img=${hasImage} need=${need} free=${models.length}; leaving ${cfg.autoModelID}`,
          )
          return
        }

        body.model = choice.id
        for (const k of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
          if (choice.output && typeof body[k] === "number" && body[k] > choice.output) body[k] = choice.output
        }
        if (body.stream && !body.stream_options) body.stream_options = { include_usage: true }

        const headers = new Headers(req.headers)
        headers.delete("content-length")
        headers.delete("content-encoding") // 重写后的 body 是未压缩 JSON
        event.request = new Request(req.url, { method: req.method, headers, body: JSON.stringify(body), signal: req.signal })

        pending.set(`${event.sessionID}:${event.kind}`, { model: choice.id, done: false, ok: false, at: Date.now() })
        sticky.set(event.sessionID, { model: choice.id, at: Date.now() })
        log(`REQ session=${event.sessionID} kind=${event.kind} img=${hasImage} need=${need} -> ${choice.id} (${choice.why})`)
      },
      { providerID: "opencode" },
    )

    await ctx.session.hook(
      "http.response",
      async (event) => {
        const rec = pending.get(`${event.sessionID}:${event.kind}`)
        if (!rec) return
        const res = event.response
        if (res.ok) {
          rec.ok = true
          rec.at = Date.now()
          // 保留一小段成功窗口：流内错误仍会走 retry hook 记录冷却；随后由 sweep 释放。
          return
        }
        rec.done = true
        let message = ""
        try {
          message = await res.clone().text()
        } catch {}
        const freeLimit = res.status === 429 && /FreeUsageLimit/i.test(message)
        const until = freeLimit
          ? (parseRetryAfter(res.headers.get("retry-after")) ?? nextUtcMidnight())
          : Date.now() + cfg.shortCooldownMs
        setCooldown(rec.model, until, freeLimit ? "FreeUsageLimit" : `http-${res.status}`)
        sticky.delete(event.sessionID)
      },
      { providerID: "opencode" },
    )

    await ctx.session.hook(
      "retry",
      (event) => {
        if (event.model.providerID !== "opencode" || event.model.id !== cfg.autoModelID) return
        const e = event.error
        const status = e.status ?? 0
        const rec = pending.get(`${event.sessionID}:primary`)
        if (rec && !rec.done) {
          rec.done = true
          const until = status === 429 ? Date.now() + cfg.freeLimitCooldownMs : Date.now() + cfg.shortCooldownMs
          setCooldown(rec.model, until, status === 429 ? "rate-limit" : `retry-${e.type ?? status}`)
        }
        // 重试已经接手：记录用完即弃，粘性到期后由后续请求重新分配。
        pending.delete(`${event.sessionID}:primary`)
        sticky.delete(event.sessionID)
        const limited = status === 429 || status >= 500 || /rate-limit|quota|internal|transport|invalid-request/.test(e.type ?? "")
        const clientError = status >= 400 && status < 500 && status !== 401
        log(`RETRY session=${event.sessionID} attempt=${event.attempt} model=${rec?.model ?? "?"} type=${e.type} status=${e.status ?? "-"}`)
        if (limited || clientError) event.decision = { retry: true, delay: cfg.retryDelayMs }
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
