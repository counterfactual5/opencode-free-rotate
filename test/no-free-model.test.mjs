#!/usr/bin/env node
// 无可用免费模型时的明确失败回归：
// - 全部冷却 / 目录为空 / 部分冷却 / 无冷却但都不适用，都由插件合成明确 400，
//   原请求体不改写（虚拟模型名不落到任何真实模型），并给出原因分类与最早可重试时间；
// - 合成响应带标记头，流经 http.response 时不冷却、不归因任何模型；
// - retry hook 不会把它变成重试；
// - 时间格式化与池子统计是纯函数，过期/已下架模型的陈旧冷却不计入。
// 全部使用临时 HOME/XDG 与 mock ctx.model.list()，不联网、不调用真实模型。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import plugin, { formatLocal, noFreeModelMessage, summarizePool } from "../src/index.js"

// 文件级兜底：整个测试进程的 XDG 状态都指向临时目录，任何未隔离的写入都绝不触碰真实状态。
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-nomodel-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-nomodel-fileguard", "home")
fs.mkdirSync(process.env.HOME, { recursive: true })

// 内部重试（v0.5.0）在测试里默认走"网络错误回退"：桩抛错 → 插件把原响应原样交回，
// 行为与 v0.4.x 一致；同时杜绝任何真实网络请求。
globalThis.fetch = async () => { throw new TypeError("fetch failed") }

const model = (id, extra = {}) => ({
  id,
  providerID: "opencode",
  enabled: true,
  status: "active",
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  limit: { context: 200_000, output: 32_000 },
  capabilities: { input: ["text"] },
  ...extra,
})
const MIN = 60_000

function isolate(t, { config = { explore: 0 }, models = [], cooldowns = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-nomodel-"))
  const home = path.join(root, "home")
  const configHome = path.join(root, "xdg-config")
  const stateHome = path.join(root, "xdg-state")
  const project = path.join(root, "project")
  fs.mkdirSync(path.join(configHome, "opencode"), { recursive: true })
  fs.mkdirSync(path.join(project, ".opencode"), { recursive: true })
  fs.mkdirSync(home, { recursive: true })

  const previous = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  }
  process.env.HOME = home
  process.env.XDG_CONFIG_HOME = configHome
  process.env.XDG_STATE_HOME = stateHome
  // 按 prefer 策略写的用例：显式固定，不随默认策略变化。
  fs.writeFileSync(path.join(project, ".opencode", "free-rotate.json"), JSON.stringify({ strategy: "prefer", ...config }))

  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  const stateDir = path.join(stateHome, "opencode", "free-rotate")
  const cooldownFile = path.join(stateDir, "free-rotate.cooldowns.json")
  if (Object.keys(cooldowns).length) {
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(cooldownFile, JSON.stringify({ version: 1, cooldowns }))
  }

  const hooks = {}
  const ctx = {
    location: { directory: project },
    model: { list: async () => models },
    event: { subscribe: async function* () {} },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn
      },
    },
  }
  const start = async () => {
    const dispose = await plugin.setup(ctx)
    return { ctx, hooks, dispose }
  }
  return { root, project, stateDir, cooldownFile, ctx, hooks, start }
}

async function request(hooks, { sessionID = "s1", kind = "primary", body } = {}) {
  const payload = body ?? { model: "free-rotate", messages: [{ role: "user", content: "hello" }] }
  const event = {
    request: new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
    sessionID,
    kind,
  }
  await hooks["http.request"](event)
  return { event, body: JSON.parse(await event.request.text()) }
}

const imageBody = () => ({
  model: "free-rotate",
  messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,x" } }] }],
})

const synthetic = async (event) => {
  assert.ok(event.response, "a synthetic response must short-circuit the request")
  assert.equal(event.response.status, 400)
  assert.equal(event.response.headers.get("x-free-rotate-blocked"), "no-free-model")
  assert.equal(event.response.headers.get("content-type"), "application/json")
  return (await event.response.json()).error
}

test("全部冷却：合成明确错误，含原因分类与最早可重试时间；原请求不改写", async (t) => {
  const base = Date.now()
  const untilA = base + 10 * MIN
  const untilB = base + 25 * MIN
  const untilC = base + 30 * MIN
  const env = isolate(t, {
    models: [model("alpha-free"), model("beta-free"), model("gamma-free")],
    cooldowns: {
      "alpha-free": { until: untilA, reason: "FreeUsageLimit" },
      "beta-free": { until: untilB, reason: "FreeUsageLimit" },
      "gamma-free": { until: untilC, reason: "model-unavailable" },
    },
  })
  const live = await env.start()
  const { event, body } = await request(live.hooks, { sessionID: "all-cooling" })
  const error = await synthetic(event)

  assert.equal(body.model, "free-rotate", "the virtual model must not be rewritten to a cooling model")
  assert.equal(error.type, "invalid_request_error")
  assert.equal(error.code, "free_rotate_no_free_model")
  assert.match(error.message, /all 3 free models are temporarily unavailable for this primary request/)
  assert.match(error.message, /2 at usage limit, 1 unavailable/)
  assert.doesNotMatch(error.message, /rate.?limit/i, "the host classifies 'rate limit' wording as retryable")
  assert.ok(error.message.includes(formatLocal(untilA)), "message must carry the earliest retry time")
  assert.match(error.message, /in 10 min\)/)
  assert.match(error.message, /never falls back to a paid model/)
  assert.equal(error.retry_at, new Date(untilA).toISOString())

  // 合成响应流经 http.response：不抛错、不新增/延长冷却、不归因任何模型。
  const before = fs.readFileSync(env.cooldownFile, "utf8")
  await live.hooks["http.response"]({ sessionID: "all-cooling", kind: "primary", response: event.response })
  assert.equal(fs.readFileSync(env.cooldownFile, "utf8"), before, "synthetic response must not touch cooldowns")

  // retry hook 必须显式否决重试：宿主会按消息把它归成 rate-limit 并退避重试十次。
  const retryEvent = {
    sessionID: "all-cooling",
    kind: "primary",
    attempt: 2,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { status: 400, type: "provider.rate-limit", message: error.message },
  }
  await live.hooks.retry(retryEvent)
  assert.deepEqual(retryEvent.decision, { retry: false }, "no-free-model failure must fail fast instead of retrying a cold pool")
  await live.dispose?.()
})

test("retry 否决只针对插件合成的失败，不影响上游真实错误的重试判定", async (t) => {
  const env = isolate(t, { models: [model("alpha-free")] })
  const live = await env.start()
  const retryWith = async (message) => {
    const event = {
      sessionID: "veto",
      kind: "primary",
      attempt: 2,
      model: { providerID: "opencode", id: "free-rotate" },
      error: { status: 400, type: "provider.invalid-request", message },
    }
    await live.hooks.retry(event)
    return event.decision
  }
  // 续写门同样属于插件合成失败：重试只会再次被拦。
  assert.deepEqual(
    await retryWith(
      "free-rotate: stateful Responses requests (previous_response_id/conversation) are not forwarded: the issuing connection cannot be verified and history cannot be reconstructed from the delta.",
    ),
    { retry: false },
  )
  // 上游自己的 400 不是合成失败：保持既有语义（普通 400 不重试、不冷却，决策不改写）。
  assert.equal(await retryWith("Upstream request failed: Model is unavailable."), undefined)
  assert.equal(await retryWith("Bad Request"), undefined)
  await live.dispose?.()
})

test("目录为空：明确说明免费目录当前不可用，不带重试时间", async (t) => {
  const env = isolate(t, { models: [] })
  const live = await env.start()
  const { event, body } = await request(live.hooks, { sessionID: "empty" })
  const error = await synthetic(event)
  assert.equal(body.model, "free-rotate")
  assert.match(error.message, /free model catalog is empty or unavailable right now/)
  assert.equal(Object.hasOwn(error, "retry_at"), false)
  await live.dispose?.()
})

test("部分冷却：说明几个在冷却、其余为何不能服务（图片请求）", async (t) => {
  const until = Date.now() + 40 * MIN
  const env = isolate(t, {
    config: { explore: 0 },
    models: [model("text-only"), model("vision-free", { capabilities: { input: ["text", "image"] } })],
    cooldowns: { "vision-free": { until, reason: "http-500" } },
  })
  const live = await env.start()
  const { event, body } = await request(live.hooks, { sessionID: "partial", body: imageBody() })
  const error = await synthetic(event)
  assert.equal(body.model, "free-rotate")
  assert.match(
    error.message,
    /no eligible free model for this primary request: 1 of 2 are cooling down \(1 server errors\); the other 1 cannot serve it \(context window or image support\)/,
  )
  assert.ok(error.message.includes(formatLocal(until)))
  await live.dispose?.()
})

test("无冷却但都不适用：不编造冷却时间，提示缩小请求或换模型", async (t) => {
  const env = isolate(t, { models: [model("text-only")] })
  const live = await env.start()
  const { event, body } = await request(live.hooks, { sessionID: "ineligible", body: imageBody() })
  const error = await synthetic(event)
  assert.equal(body.model, "free-rotate")
  assert.match(error.message, /none of the 1 free models can serve this primary request/)
  assert.doesNotMatch(error.message, /Earliest retry|cooling down/)
  assert.match(error.message, /Reduce the request size, or switch this session to another model/)
  await live.dispose?.()
})

test("压缩请求全冷却：明确指出会话压缩无法执行及恢复办法", async (t) => {
  const until = Date.now() + 58 * MIN
  const env = isolate(t, {
    models: [model("alpha-free"), model("beta-free")],
    cooldowns: {
      "alpha-free": { until, reason: "FreeUsageLimit" },
      "beta-free": { until: until + 5 * MIN, reason: "FreeUsageLimit" },
    },
  })
  const live = await env.start()
  const { event, body } = await request(live.hooks, {
    sessionID: "compact",
    kind: "compaction",
    body: { model: "free-rotate", messages: [{ role: "user", content: "x".repeat(1_000) }] },
  })
  const error = await synthetic(event)
  assert.equal(body.model, "free-rotate")
  assert.match(error.message, /for this compaction request/)
  assert.match(error.message, /Session compaction could not run/)
  assert.match(error.message, /switch this session to another model and run \/compact/)
  await live.dispose?.()
})

test("时间格式化：时差可注入，输出稳定", () => {
  const at = Date.UTC(2026, 11, 16, 5, 4, 47)
  assert.equal(formatLocal(at, 480), "2026-12-16 13:04 GMT+8")
  assert.equal(formatLocal(at, 0), "2026-12-16 05:04 GMT+0")
  assert.equal(formatLocal(at, -300), "2026-12-16 00:04 GMT-5")
  assert.equal(formatLocal(at, 330), "2026-12-16 10:34 GMT+5:30")
})

test("池子统计：过期冷却与已下架模型的陈旧冷却都不计入", () => {
  const now = 1_000_000
  const models = [model("alpha-free"), model("beta-free"), model("gamma-free")]
  const cooldown = new Map([
    ["alpha-free", { until: now + 5 * MIN, reason: "FreeUsageLimit" }],
    ["beta-free", { until: now - 1, reason: "FreeUsageLimit" }], // 已过期
    ["gone-model", { until: now + MIN, reason: "FreeUsageLimit" }], // 已不在目录
    ["gamma-free", { until: now + 20 * MIN, reason: "retry-transport" }],
  ])
  const s = summarizePool(models, cooldown, now)
  assert.equal(s.total, 3)
  assert.deepEqual(
    s.cooling.map((c) => c.id),
    ["alpha-free", "gamma-free"],
  )
  assert.deepEqual(s.counts, { "rate-limited": 1, "server-error": 1 })
  assert.equal(s.earliest, now + 5 * MIN, "earliest must ignore stale entries of removed models")

  assert.equal(noFreeModelMessage(s, { kind: "primary", now }).includes("in 5 min"), true)
  assert.equal(summarizePool([], new Map(), now).earliest, null)
})

test("原因分类：各类冷却原因归入正确类别", () => {
  const now = 0
  const cases = {
    "FreeUsageLimit": "rate-limited",
    "http-429": "rate-limited",
    "rate-limit": "rate-limited",
    "model-unavailable": "unavailable",
    "http-503": "server-error",
    "retry-provider.internal": "server-error",
    "request-timeout": "timed out",
    persisted: "other",
  }
  for (const [reason, expected] of Object.entries(cases)) {
    const s = summarizePool([model("m")], new Map([["m", { until: 1, reason }]]), now)
    assert.deepEqual(s.counts, { [expected]: 1 }, reason)
  }
})
