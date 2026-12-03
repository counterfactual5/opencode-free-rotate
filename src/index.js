import fs from "fs"
import os from "os"
import path from "path"

// 极简免费轮换：免费池不再写死在配置里，运行时从 OpenCode 模型目录（ctx.model.list()）过滤。
// 保留：视觉过滤、上下文过滤、会话粘性、失败冷却 + 换模型、gzip 请求体解压。
// 可选配置：项目 .opencode/free-rotate.json 或 ~/.config/opencode/free-rotate.json，
// 只读 autoModelID / shortCooldownMs / freeLimitCooldownMs / retryDelayMs /
// contextReserve / catalogTtlMs / explore / prefer / exclude / contextLimit；
// tiers 等旧字段忽略。
//
// 虚拟模型上报给 OpenCode 的 context 窗口是动态的：取"当前可用"（目录内且未冷却）模型的
// 最大值，再被 contextLimit 封顶；没有可用模型时用 contextLimit。单次请求的输出上限
// 不单独上报/维护——直接 clamp 到所选模型自己的 output，所以这里不再有 outputLimit。
// OpenCode 用 context 决定何时压缩，池子一变（目录刷新、冷却开始/到期）就
// ctx.model.reload() 让 OpenCode 重放 transform —— 且只在值真的变了时才 reload。
//
// 文件结构：text.js 纯工具（token/脱敏/XDG），catalog.js 免费池与冷却持久化，
// 本文件是插件入口：读配置、注册 transform、接三个 session hook。

import {
  countTokens,
  estimateTokens,
  messageHasImage,
  nextUtcMidnight,
  parseRetryAfter,
  errorRetryAfter,
  resolveXdg,
  redactSecrets,
} from "./text.js"
import {
  COOLDOWN_FILE,
  COOLDOWN_REFRESH_MS_EXPORT,
  isFreeModel,
  effectiveContext,
  readCooldowns,
  writeCooldown,
  sweepMemory,
} from "./catalog.js"

// 供测试与外部复用（全部经本入口导出，保持 package.json 的 exports 不变）。
export { countTokens, estimateTokens, resolveXdg, redactSecrets }
export { isFreeModel, effectiveContext, readCooldowns, writeCooldown, sweepMemory }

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
  contextLimit: 1_048_576,
}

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
      contextLimit: userCfg.contextLimit ?? DEFAULTS.contextLimit,
    }

    const log = (msg) => {
      try {
        // 日志不含请求体、请求头、session ID 或用户配置值；错误信息先脱敏。
        fs.appendFileSync(logFile, `${new Date().toISOString()} pid=${process.pid} ${redactSecrets(msg)}\n`, { mode: 0o600 })
      } catch {}
    }

    // ---- 免费池：运行时从 OpenCode 模型目录过滤，不再依赖每日同步 ----
    // 目录与冷却状态必须在 model.transform 之前声明：回调可能被同步调用，
    // 回调里读到的必须是已初始化的值（否则 TDZ ReferenceError，模型根本注册不上）。
    let catalog = null
    let catalogAt = 0
    const bustCatalog = () => {
      catalog = null
      catalogAt = 0
    }

    // ---- 冷却：从独立文件恢复；多进程共享该文件，每次写入前重新读取并合并 ----
    const cooldown = readCooldowns(cooldownFile)
    let cooldownAt = Date.now()
    const refreshCooldowns = (now, force = false) => {
      if (!force && now - cooldownAt < COOLDOWN_REFRESH_MS_EXPORT) return
      cooldownAt = now
      for (const [model, rec] of readCooldowns(cooldownFile, now)) {
        const cur = cooldown.get(model)
        if (!cur || cur.until < rec.until) cooldown.set(model, rec)
      }
      for (const [model, rec] of cooldown) if (!(rec?.until > now)) cooldown.delete(model)
    }

    // ---- 虚拟模型 context 窗口：跟随"当前可用"的免费池 ----
    // transform 回调是同步的，不能在里面 await：回调只读这里的内存状态，
    // 状态一变就由 syncLimit 触发 ctx.model.reload()，OpenCode 会重放回调。
    // output 不在这里维护：单次请求的输出由 http.request clamp 到所选模型自己的 output。
    const computeContext = () => effectiveContext(catalog, cooldown, Date.now(), { context: cfg.contextLimit })
    let replayed = null // 最近一次回调真正写进注册表的 context
    let replaySeq = 0 // 回调每执行一次 +1，用来确认 reload 是否真的触发了重放
    let reloading = false
    let ready = false // transform 注册完成后才开始同步
    const syncLimit = () => {
      if (!ready || reloading || typeof ctx.model?.reload !== "function") return
      const next = computeContext()
      if (next === replayed) return
      reloading = true
      const seqBefore = replaySeq
      log(`LIMIT_RELOAD context=${next}`)
      Promise.resolve()
        .then(() => ctx.model.reload())
        .catch((e) => log(`RELOAD_ERROR ${e?.message ?? e}`))
        .finally(() => {
          reloading = false
          // 只有这次 reload 真的重放了回调、且状态在途中有变，才再来一次；
          // reload 没触发重放时直接停，避免成环。
          if (replaySeq > seqBefore && computeContext() !== replayed) syncLimit()
        })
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
            // 只维护动态 context（被 contextLimit 封顶）；output 不上报也不覆盖，
            // 保持 OpenCode 的默认值——单次请求输出由 http.request clamp 到所选模型自己的 output。
            // 必须同步且便宜：OpenCode 每次 rebuild 都会重放这里。
            if (!model.limit || typeof model.limit !== "object") model.limit = {}
            model.limit.context = computeContext()
            replaySeq++
            replayed = model.limit.context
          })
        })
        ready = true
        if (skipped) log(`REGISTER_SKIP ${skipped}`)
        else log(`REGISTER_OK ${cfg.autoModelID}`)
      } catch (e) {
        log(`REGISTER_ERROR ${e?.message ?? e}`)
      }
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
      syncLimit() // 目录变了，上报窗口可能也要跟着变
      return catalog
    }

    // 目录变更：立即刷新目录并同步窗口。防抖是因为我们自己的 reload 也会触发
    // model.updated；刷新后窗口不变就不会再 reload，成环即止。
    let refreshTimer = null
    const scheduleCatalogRefresh = (delay = 200) => {
      clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => {
        refreshTimer = null
        bustCatalog()
        void getFreeModels()
      }, delay)
      refreshTimer.unref?.()
    }

    // 目录变更时失效缓存；订阅失败则退回 TTL。
    let controller
    try {
      controller = new AbortController()
      void (async () => {
        for await (const _ of ctx.event.subscribe({ types: ["model.updated"], signal: controller.signal })) {
          scheduleCatalogRefresh()
        }
      })().catch(() => {})
    } catch {}

    // 冷却到期：到点重新读一次，让上报窗口及时恢复，而不是等下一次请求。
    let expiryTimer = null
    const scheduleExpiry = () => {
      clearTimeout(expiryTimer)
      expiryTimer = null
      const now = Date.now()
      let earliest = Infinity
      for (const rec of cooldown.values()) if (rec?.until > now && rec.until < earliest) earliest = rec.until
      if (!Number.isFinite(earliest)) return
      expiryTimer = setTimeout(
        () => {
          expiryTimer = null
          refreshCooldowns(Date.now(), true)
          scheduleExpiry()
          syncLimit()
        },
        Math.min(earliest - now + 50, 2_000_000_000),
      )
      expiryTimer.unref?.()
    }
    const cooldownsChanged = () => {
      scheduleExpiry()
      syncLimit()
    }

    // 启动时先拉一次目录，让第一次列模型就上报真实窗口而不是兜底值。
    await getFreeModels()
    scheduleExpiry() // 恢复的持久化冷却也需要到期定时器

    // ---- 状态：会话粘性 / 进行中的请求 ----
    const sticky = new Map() // sessionID -> { model, at }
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
      cooldownsChanged() // 可用池变小，上报窗口可能也要随之下降
    }

    log(
      `loaded: catalog=runtime(ctx.model.list) free=${catalog?.length ?? "?"} limit=${computeContext()} prefer=${cfg.prefer.length} exclude=${cfg.exclude.length} cooldown={persisted:${cooldown.size}}`,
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
        syncLimit() // 定时器被挂起时，冷却过期只能靠请求路径发现
        sweepMemory({ pending, sticky, assigned }, now)
        const hasImage = messageHasImage(body.messages)
        const need = estimateTokens(body.messages)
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
        if (body.stream && !body.stream_options) body.stream_options = { include_usage: true }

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
          // 保留一小段成功窗口：流内错误仍会走 retry hook 记录冷却；随后由 sweep 释放。
          return
        }
        rec.done = true
        removePending(key, rec)
        let message = ""
        if (res.status === 429) {
          try {
            message = await res.clone().text()
          } catch {}
        }
        const retryAfter = parseRetryAfter(res.headers.get("retry-after"))
        if (res.status === 429) {
          const freeLimit = /FreeUsageLimit/i.test(message)
          const until = freeLimit ? (retryAfter ?? nextUtcMidnight()) : (retryAfter ?? Date.now() + cfg.shortCooldownMs)
          setCooldown(rec.model, until, freeLimit ? "FreeUsageLimit" : "http-429")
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
        if (rec && !rec.done) {
          rec.done = true
          removePending(key, rec)
          if (status === 429) {
            const until = errorRetryAfter(e) ?? Date.now() + cfg.freeLimitCooldownMs
            setCooldown(rec.model, until, "rate-limit")
          } else if (status >= 500) {
            setCooldown(rec.model, Date.now() + cfg.shortCooldownMs, `retry-${e.type ?? status}`)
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
        } else if (retryable) event.decision = { retry: true, delay: cfg.retryDelayMs }
      },
      { providerID: "opencode" },
    )

    return () => {
      clearTimeout(refreshTimer)
      clearTimeout(expiryTimer)
      try {
        controller?.abort()
      } catch {}
    }
  },
}
