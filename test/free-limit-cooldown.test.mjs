#!/usr/bin/env node
// 额度冷却上限：网关回 FreeUsageLimit 且不带 Retry-After 时，冷却不得超过配置的
// freeLimitCooldownMs。v0.5.9 及以前会冷却到下一个 UTC 午夜（最长近 24h），
// 盖掉用户配置——一次额度报错就能把模型停一整天。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import plugin from "../src/index.js"

// 文件级兜底：整个测试进程的 XDG 状态都指向临时目录，任何未隔离的写入都不触碰真实状态。
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-free-limit-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-free-limit-fileguard", "home")
fs.mkdirSync(process.env.HOME, { recursive: true })

// 内部重试走 fetch：打桩杜绝真实网络请求（抛错 → 冷却已由 applyCooldown 落盘）。
globalThis.fetch = async () => { throw new TypeError("fetch failed") }

const FREE_LIMIT_BODY = JSON.stringify({
  type: "error",
  error: { type: "FreeUsageLimitError", message: "Free usage limit reached." },
})

const model = {
  id: "alpha",
  providerID: "opencode",
  enabled: true,
  status: "active",
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  limit: { context: 200_000, output: 32_000 },
  capabilities: { input: ["text"] },
}

// 跑一次 请求→响应，返回该模型落盘的冷却到期时间与理由。
async function cooldownAfter(t, { config, status = 429, body, headers = {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-free-limit-"))
  const previous = {
    HOME: process.env.HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  }
  process.env.HOME = path.join(root, "home")
  process.env.XDG_STATE_HOME = path.join(root, "state")
  process.env.XDG_CONFIG_HOME = path.join(root, "config")
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  const project = path.join(root, "project")
  fs.mkdirSync(path.join(project, ".opencode"), { recursive: true })
  fs.writeFileSync(path.join(project, ".opencode", "free-rotate.json"), JSON.stringify(config))

  const hooks = {}
  await plugin.setup({
    location: { directory: project },
    model: { list: async () => [model] },
    event: { subscribe: async function* () {} },
    session: { hook: async (name, fn) => { hooks[name] = fn } },
  })

  const started = Date.now()
  const sessionID = "free-limit-session"
  const event = {
    sessionID,
    kind: "primary",
    request: new Request("http://localhost/mock", {
      method: "POST",
      body: JSON.stringify({ model: "free-rotate", messages: [{ content: "x" }] }),
    }),
  }
  await hooks["http.request"](event)
  await hooks["http.response"]({
    sessionID,
    kind: "primary",
    response: new Response(body, { status, headers }),
  })

  const file = path.join(root, "state", "opencode", "free-rotate", "free-rotate.cooldowns.json")
  const state = JSON.parse(fs.readFileSync(file, "utf8"))
  const rec = state.cooldowns?.alpha
  assert.ok(rec, `expected a cooldown entry for alpha, got: ${JSON.stringify(state.cooldowns)}`)
  return { until: rec.until, reason: rec.reason, started }
}

const within = (actual, expected, toleranceMs, label) =>
  assert.ok(
    Math.abs(actual - expected) <= toleranceMs,
    `${label}: expected ~${expected}ms, got ${actual}ms (diff ${actual - expected}ms)`,
  )

test("free limit without Retry-After is capped by freeLimitCooldownMs", async (t) => {
  const { until, reason, started } = await cooldownAfter(t, {
    config: { freeLimitCooldownMs: 60_000 },
    body: FREE_LIMIT_BODY,
  })
  assert.equal(reason, "FreeUsageLimit")
  // 必须停在配置值附近，而不是下一个 UTC 午夜（可能还有 20 多小时）
  within(until - started, 60_000, 5_000, "cooldown length")
})

test("gateway Retry-After still wins over the configured cap", async (t) => {
  const { until, started } = await cooldownAfter(t, {
    config: { freeLimitCooldownMs: 60_000 },
    body: FREE_LIMIT_BODY,
    headers: { "retry-after": "120" },
  })
  within(until - started, 120_000, 5_000, "cooldown length")
})

test("plain 429 keeps using freeLimitCooldownMs", async (t) => {
  const { until, reason, started } = await cooldownAfter(t, {
    config: { freeLimitCooldownMs: 60_000 },
    status: 429,
    body: "rate limited",
  })
  assert.equal(reason, "rate-limit")
  within(until - started, 60_000, 5_000, "cooldown length")
})

test("next UTC midnight still wins when it is sooner than the configured window", async (t) => {
  const { until } = await cooldownAfter(t, {
    config: { freeLimitCooldownMs: 48 * 60 * 60_000 },
    body: FREE_LIMIT_BODY,
  })
  const midnight = new Date()
  midnight.setUTCHours(24, 0, 0, 0)
  within(until, midnight.getTime(), 5_000, "cooldown until")
})
