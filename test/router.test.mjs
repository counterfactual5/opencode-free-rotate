#!/usr/bin/env node
// 离线、可重复的卫生测试：冷却跨重启持久化、多进程合并、过期清理、
// pending/sticky/assigned 内存清理，以及 gzip / 目录过滤 / 重试 / 粘性等原有行为。
// usage: node test-free-rotate-hygiene.mjs [path/to/free-rotate.js]
// 全程 mock ctx.model.list()，不联网、不调用真实模型；所有写入都在临时目录内。
import fs from "fs"
import os from "os"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"

let failed = 0
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? `  ${extra}` : ""}`)
  if (!cond) failed++
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-hygiene-"))
const project = path.join(root, "project")
const projectConfigDir = path.join(project, ".opencode")
const stateHome = path.join(root, "xdg-state")
const configHome = path.join(root, "xdg-config")
const dataDir = path.join(stateHome, "opencode", "free-rotate")
const fakeHome = path.join(root, "home")
fs.mkdirSync(projectConfigDir, { recursive: true })
fs.mkdirSync(path.join(fakeHome, ".config", "opencode"), { recursive: true })
fs.mkdirSync(path.join(configHome, "opencode"), { recursive: true })
// 隔离 HOME 与 XDG：即使配置查找回退，也不会碰到真实用户目录。
process.env.HOME = fakeHome
process.env.XDG_CONFIG_HOME = configHome
process.env.XDG_STATE_HOME = stateHome

// 内部重试（v0.5.0）在测试里默认走"网络错误回退"：桩抛错 → 插件把原响应原样交回，
// 行为与 v0.4.x 一致；同时杜绝任何真实网络请求。
globalThis.fetch = async () => { throw new TypeError("fetch failed") }


const cfg = {
  autoModelID: "free-rotate",
  shortCooldownMs: 60_000,
  freeLimitCooldownMs: 3_600_000,
  retryDelayMs: 7,
  contextReserve: 100,
  catalogTtlMs: 60_000,
  // 只有一种策略（健康感知轮询）；prefer 只决定同健康档内的顺序。
  prefer: ["alpha-free", "beta-free", "small-free"],
  exclude: ["excluded-free"],
}
fs.writeFileSync(path.join(projectConfigDir, "free-rotate.json"), JSON.stringify(cfg))

// 用户既有 state 文件的哨兵：插件不得读取/覆盖它。
const stateFile = path.join(projectConfigDir, "free-rotate.state.json")
const stateBefore = JSON.stringify({ models: { "alpha-free": { cooldownUntil: "2999-01-01T00:00:00Z" } }, keep: "user-data" })
fs.writeFileSync(stateFile, stateBefore)

const mkModel = (id, extra = {}) => ({
  id,
  providerID: "opencode",
  enabled: true,
  status: "active",
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  limit: { context: 200_000, output: 8_000 },
  capabilities: { input: ["text"] },
  ...extra,
})

const models = [
  mkModel("alpha-free", { limit: { context: 20_000, output: 8_000 } }),
  mkModel("beta-free", { capabilities: { input: ["text", "image"] } }),
  mkModel("small-free", { limit: { context: 5_000, output: 4_000 } }),
  mkModel("novision-free"),
  mkModel("paid-free", { cost: [{ input: 1, output: 2 }] }),
  mkModel("disabled-free", { enabled: false }),
  mkModel("excluded-free"),
  mkModel("other-proxy", { providerID: "other" }),
  mkModel("free-rotate"),
]

const pluginPath = path.resolve(
  process.argv[2] ??
    path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js"),
)
const mod = await import(pathToFileURL(pluginPath).href)
const { default: plugin, readCooldowns, writeCooldown, sweepMemory } = mod
check("plugin exports default setup", typeof plugin?.setup === "function")
check("plugin exports hygiene helpers", [readCooldowns, writeCooldown, sweepMemory].every((f) => typeof f === "function"))
if (failed) {
  console.log("\nplugin 缺少卫生辅助导出，后续测试跳过")
  process.exit(1)
}

function makeCtx() {
  const hooks = {}
  const ctx = {
    location: { directory: project },
    model: { list: async () => models },
    event: {
      subscribe: async function* () {},
    },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn
      },
    },
  }
  return { ctx, hooks }
}

async function start() {
  const { ctx, hooks } = makeCtx()
  const dispose = await plugin.setup(ctx)
  return { hooks, dispose }
}

const requestFor = async (hooks, { sessionID = "s1", kind = "primary", body, gzip = false } = {}) => {
  const payload = body ?? { model: "free-rotate", messages: [{ role: "user", content: "hello" }] }
  const json = JSON.stringify(payload)
  const headers = { "content-type": "application/json" }
  let data = json
  if (gzip) {
    const bytes = await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer()
    data = bytes
    headers["content-encoding"] = "gzip"
  }
  const event = {
    request: new Request("http://localhost/v1/chat/completions", { method: "POST", headers, body: data }),
    sessionID,
    kind,
  }
  await hooks["http.request"](event)
  return { event, body: JSON.parse(await event.request.text()) }
}

const respond = (hooks, { sessionID = "s1", kind = "primary", status = 200, body = "ok", retryAfter } = {}) => {
  const headers = retryAfter ? { "retry-after": String(retryAfter) } : {}
  return hooks["http.response"]({
    sessionID,
    kind,
    response: new Response(body, { status, headers }),
  })
}

const pickOf = (body) => body.model
// 每个阶段前重置轮询计数（可选连健康记忆一起），使断言的期望值只取决于本阶段的输入。
const resetRouting = ({ health = false } = {}) => {
  const file = path.join(dataDir, "free-rotate.round-robin.json")
  let state = { version: 1, n: 0, okAt: {}, failAt: {} }
  if (!health) {
    try { state = { ...JSON.parse(fs.readFileSync(file, "utf8")), n: 0 } } catch {}
  }
  fs.writeFileSync(file, JSON.stringify(state))
}

// ---- 1. 目录过滤 + 粘性 ----
let live = await start()
let r1 = await requestFor(live.hooks, { sessionID: "filter-1" })
check("过滤: 选中免费池内首选模型", pickOf(r1.body) === "alpha-free", pickOf(r1.body))
check("请求: 非 auto 模型不修改", (await requestFor(live.hooks, { body: { model: "other-model", messages: [] } })).body.model === "other-model")
const rSticky = await requestFor(live.hooks, { sessionID: "filter-1" })
check("粘性: 同会话沿用同一模型", pickOf(rSticky.body) === "alpha-free", pickOf(rSticky.body))
await respond(live.hooks, { sessionID: "filter-1", status: 200 })

// ---- 2. gzip 请求体 + 能力过滤 ----
resetRouting({ health: true })
live.dispose?.()
live = await start()
const gz = await requestFor(live.hooks, {
  sessionID: "gzip-1",
  gzip: true,
  body: { model: "free-rotate", messages: [{ role: "user", content: "hello" }], stream: true },
})
check("gzip: 解压并重写模型", pickOf(gz.body) === "alpha-free", pickOf(gz.body))
check("gzip: 移除 content-encoding", !gz.event.request.headers.get("content-encoding"))
check("gzip: stream 自动补 include_usage", gz.body.stream_options?.include_usage === true)
await respond(live.hooks, { sessionID: "gzip-1", status: 200 })

const img = await requestFor(live.hooks, {
  sessionID: "img-1",
  body: {
    model: "free-rotate",
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,x" } }] }],
  },
})
check("过滤: 图片请求只选视觉模型", pickOf(img.body) === "beta-free", pickOf(img.body))
await respond(live.hooks, { sessionID: "img-1", status: 200 })

const long = await requestFor(live.hooks, {
  sessionID: "long-1",
  body: { model: "free-rotate", messages: [{ role: "user", content: "x".repeat(100_000) }] },
})
check("过滤: 超出上下文的模型被跳过", pickOf(long.body) === "beta-free", pickOf(long.body))
await respond(live.hooks, { sessionID: "long-1", status: 200 })

// ---- 3. 失败冷却 + 跨重启持久化 ----
resetRouting({ health: true })
live.dispose?.()
live = await start()
const fail = await requestFor(live.hooks, { sessionID: "cool-1", body: { model: "free-rotate", messages: [{ role: "user", content: "hello" }] } })
check("冷却前: 首选 alpha", pickOf(fail.body) === "alpha-free", pickOf(fail.body))
await respond(live.hooks, { sessionID: "cool-1", status: 429, body: "FreeUsageLimit", retryAfter: 30 })
const cooldownFile = path.join(dataDir, "free-rotate.cooldowns.json")
const persisted = readCooldowns(cooldownFile)
check("冷却: 写入独立文件", persisted.has("alpha-free"))
check("冷却: FreeUsageLimit 使用 Retry-After", (persisted.get("alpha-free")?.until ?? 0) > Date.now() + 20_000)
live.dispose?.()
live = await start() // 模拟重启：内存状态全部重建
resetRouting()
const afterRestart = await requestFor(live.hooks, { sessionID: "cool-2" })
check("重启: 冷却仍然生效", pickOf(afterRestart.body) === "beta-free", pickOf(afterRestart.body))
check("重启: 冷却理由保留", /FreeUsageLimit/.test(readCooldowns(cooldownFile).get("alpha-free")?.reason ?? ""))
await respond(live.hooks, { sessionID: "cool-2", status: 200 })

// ---- 4. 重试 hook ----
resetRouting()
const retryReq = await requestFor(live.hooks, { sessionID: "retry-1" })
check("重试前: 选到非冷却模型", pickOf(retryReq.body) === "beta-free", pickOf(retryReq.body))
const retryEvent = {
  sessionID: "retry-1",
  attempt: 1,
  model: { providerID: "opencode", id: "free-rotate" },
  error: { status: 429, type: "rate-limit" },
}
await live.hooks.retry(retryEvent)
check("重试: 允许重试且使用配置延迟", retryEvent.decision?.retry === true && retryEvent.decision?.delay === 7, JSON.stringify(retryEvent.decision))
const afterRetry = readCooldowns(cooldownFile)
check("重试: 429 触发长冷却并持久化", (afterRetry.get("beta-free")?.until ?? 0) > Date.now() + 3_000_000)

// ---- 5. 冷却文件：过期项丢弃 + 多进程合并 ----
const unitFile = path.join(root, "cooldowns-unit.json")
const t0 = Date.now()
fs.writeFileSync(
  unitFile,
  JSON.stringify({
    cooldowns: {
      expired: { until: t0 - 1_000, reason: "old" },
      keep: { until: t0 + 60_000, reason: "other-process" },
      other: { until: t0 + 30_000, reason: "other-process" },
    },
  }),
)
const loaded = readCooldowns(unitFile, t0)
check("过期清理: 丢弃过期项", !loaded.has("expired"))
check("过期清理: 保留未过期项", loaded.has("keep") && loaded.has("other"))
const merged = writeCooldown(unitFile, "mine", t0 + 120_000, "test", t0)
check("多进程合并: 追加自己的条目", merged.has("mine"))
check("多进程合并: 不覆盖其它进程条目", merged.has("keep") && merged.has("other"))
check("多进程合并: 不写回过期项", !merged.has("expired"))
check("原子写: 无残留 tmp", !fs.readdirSync(dataDir).some((f) => f.includes(".tmp")))

// 损坏文件不应抛错。
fs.writeFileSync(unitFile, "{not json")
check("损坏文件: 当作空冷却", readCooldowns(unitFile).size === 0)

// ---- 6. pending / sticky / assigned 内存清理 ----
const now = 10_000_000
const mem = {
  pending: new Map([
    ["inflight", [{ model: "a", done: false, at: now - 1_000 }]],
    ["done", [{ model: "a", done: true, at: now - 1_000 }]],
    ["stale", [{ model: "a", done: false, at: now - 2 * 60 * 60_000 }]],
    ["ok-fresh", [{ model: "a", done: false, ok: true, at: now - 60_000 }]],
    ["ok-old", [{ model: "a", done: false, ok: true, at: now - 6 * 60_000 }]],
  ]),
  sticky: new Map([
    ["fresh", { model: "a", at: now - 1_000 }],
    ["old", { model: "a", at: now - 7 * 60 * 60_000 }],
  ]),
  assigned: new Map([
    ["fresh", now - 1_000],
    ["old", now - 25 * 60 * 60_000],
  ]),
}
sweepMemory(mem, now)
check("pending: 进行中的请求保留", mem.pending.has("inflight"))
check("pending: 已完成请求释放", !mem.pending.has("done"))
check("pending: 超时请求释放", !mem.pending.has("stale"))
check("pending: 成功窗口内保留（等流内 retry）", mem.pending.has("ok-fresh"))
check("pending: 成功窗口过期后释放", !mem.pending.has("ok-old"))
check("sticky: 活跃会话保留", mem.sticky.has("fresh"))
check("sticky: 过期会话释放", !mem.sticky.has("old"))
check("assigned: 活跃会话保留", mem.assigned.has("fresh"))
check("assigned: 过期会话释放", !mem.assigned.has("old"))

// 会话数量上限：仅清最老的，不碰进行中的 pending。
const big = { pending: new Map(), sticky: new Map(), assigned: new Map() }
for (let i = 0; i < 5; i++) big.sticky.set(`s${i}`, { model: "a", at: now })
sweepMemory(big, now, { maxSessions: 2 })
check("会话上限: 裁剪到上限", big.sticky.size === 2)
check("会话上限: 保留最新会话", big.sticky.has("s3") && big.sticky.has("s4"))

// ---- 7. 用户旧 state 未被触碰 ----
check("用户 state: 内容未被覆盖", fs.readFileSync(stateFile, "utf8") === stateBefore)
check("用户 state: 冷却使用独立文件", fs.existsSync(cooldownFile) && !/"cooldowns"/.test(fs.readFileSync(stateFile, "utf8")))

console.log(`\n${failed ? `FAILED ${failed}` : "ALL PASS"}  (tmp: ${root})`)
if (!failed) fs.rmSync(root, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
