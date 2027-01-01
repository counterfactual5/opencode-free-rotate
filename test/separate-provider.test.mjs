#!/usr/bin/env node
// 独立 provider 测试：验证 canonical opencode 实例注册、请求原样透传、hook 注册与回退。
//
// 设计要点（v0.5.9 起）：独立 provider 直接指向 opencode 真实 endpoint，并把
// integrationID 声明为 opencode——宿主因此给它注入官方认证，免费额度与在 picker
// 里直接选免费模型一致。插件**不再**改写 URL、**不再**增删认证头。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const pluginPath = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js")).href
const { default: plugin } = await import(pluginPath)

// 内部重试会走 fetch：打桩杜绝真实网络请求。
globalThis.fetch = async () => { throw new TypeError("fetch failed") }

const NULL_COST = () => [{ input: 0, output: 0, cache: { read: 0, write: 0 } }]
const model = (id, extra = {}) => ({
  id,
  providerID: "opencode",
  enabled: true,
  status: "active",
  cost: NULL_COST(),
  limit: { context: 200_000, output: 32_000 },
  capabilities: { input: ["text"] },
  ...extra,
})

const GATEWAY = "https://opencode.ai/inference/openai/v1/chat/completions"

function isolate(t, { config, models = [], providerSettings, providerInfo } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-sep-"))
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

  if (config) fs.writeFileSync(path.join(project, ".opencode", "free-rotate.json"), JSON.stringify(config))

  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  const providerCalls = []
  const modelTransformCalls = []
  const hooks = {}
  const providerEditorCalls = []

  const ctx = {
    location: { directory: project },
    model: {
      list: async () => models,
      transform: async (callback) => {
        modelTransformCalls.push(callback)
        return { dispose: async () => {} }
      },
    },
    provider: {
      get: async (opts) => {
        providerCalls.push(opts)
        if (opts.providerID === "opencode") {
          if (providerInfo) return providerInfo
          return { data: { settings: providerSettings || { baseURL: "https://opencode.ai/v1", apiKey: "test-key" } } }
        }
        return undefined
      },
      transform: async (callback) => {
        await callback({
          get: (id) => providerEditorCalls.find(p => p.id === id),
          add: (entry) => { providerEditorCalls.push(entry.info) },
          update: (id, fn) => {
            const existing = providerEditorCalls.find(p => p.id === id)
            if (existing) fn(existing)
          },
          remove: (id) => {
            const idx = providerEditorCalls.findIndex(p => p.id === id)
            if (idx >= 0) providerEditorCalls.splice(idx, 1)
          },
        })
        return { dispose: async () => {} }
      },
    },
    event: { subscribe: async function* () {} },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn
      },
    },
  }

  const start = async () => {
    const dispose = await plugin.setup(ctx)
    return { ctx, hooks, dispose, providerCalls, providerEditorCalls, modelTransformCalls }
  }
  return { root, home, configHome, stateHome, project, ctx, hooks, modelTransformCalls, providerEditorCalls, start }
}

// 跑一次 model.transform 回调，收集插件注册了哪些别名模型。
async function runModelTransform(modelTransformCalls, availableProviders) {
  const registered = []
  await modelTransformCalls[0]({
    provider: { get: (id) => (availableProviders.includes(id) ? {} : undefined) },
    get: (provider, id) => registered.find(m => m.providerID === provider && m.id === id),
    update: (provider, id, fn) => {
      const m = { id, providerID: provider }
      fn(m)
      registered.push(m)
    },
  })
  return registered
}

const requestEvent = (sessionID, url = GATEWAY, headers = { "content-type": "application/json" }) => ({
  sessionID,
  kind: "primary",
  model: { variant: null },
  request: new Request(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "fr-auto", messages: [{ role: "user", content: "test" }] }),
  }),
})

test("separate provider: providerID creates a canonical opencode instance pointing at the real gateway", async (t) => {
  const { providerCalls, providerEditorCalls } = await isolate(t, {
    config: { providerID: "free-rotate", autoModelID: "fr-auto" },
    models: [model("test-free")],
  }).start()

  // 必须先读 opencode 的真实 endpoint
  assert.ok(providerCalls.some(c => c.providerID === "opencode"))

  const fr = providerEditorCalls.find(p => p.id === "free-rotate")
  assert.ok(fr, "separate provider should be created")
  assert.equal(fr.name, "Free Rotate")
  // 直连真实网关：没有占位 baseURL，也就不需要任何重定向
  assert.equal(fr.settings?.baseURL, "https://opencode.ai/v1")
  // 声明为 opencode 集成实例：宿主据此注入官方认证（会话 token / 客户端标识）
  assert.equal(fr.integrationID, "opencode")
})

test("separate provider: models registered under separate provider", async (t) => {
  const { modelTransformCalls } = await isolate(t, {
    config: { providerID: "free-rotate", aliases: [{ id: "fr-auto" }, { id: "fr-200k", context: 200000 }] },
    models: [model("test-free")],
  }).start()

  assert.ok(modelTransformCalls.length > 0)
  const registered = await runModelTransform(modelTransformCalls, ["free-rotate"])

  // Should register under free-rotate, not opencode
  assert.equal(registered.length, 2)
  assert.ok(registered.every(m => m.providerID === "free-rotate"))
  assert.ok(registered.some(m => m.id === "fr-auto"))
  assert.ok(registered.some(m => m.id === "fr-200k"))
})

test("separate provider: hooks registered for separate provider", async (t) => {
  const { hooks } = await isolate(t, {
    config: { providerID: "free-rotate" },
    models: [model("test-free")],
  }).start()

  assert.ok(hooks["http.request"])
  assert.ok(hooks["http.response"])
  assert.ok(hooks["retry"])
})

test("separate provider: request passes through untouched — no URL rewrite, official auth preserved", async (t) => {
  const { hooks } = await isolate(t, {
    config: { providerID: "free-rotate", autoModelID: "fr-auto" },
    models: [model("test-free")],
  }).start()

  const event = requestEvent("pass-through", GATEWAY, {
    "content-type": "application/json",
    authorization: "Bearer official-session-token",
    "x-opencode-client": "desktop",
    "x-opencode-org-id": "wrk_test",
    "x-opencode-session": "ses_test",
  })
  await hooks["http.request"](event)

  assert.ok(event.request)
  // URL 原样：重定向时代这里会被改写（丢掉 /inference/openai/v1 前缀）
  assert.equal(event.request.url, GATEWAY)
  // 官方认证必须保留：v0.5.6–v0.5.8 会删掉 authorization，导致网关按"非官方客户端"限流
  assert.equal(event.request.headers.get("authorization"), "Bearer official-session-token")
  assert.equal(event.request.headers.get("x-opencode-client"), "desktop")
  assert.equal(event.request.headers.get("x-opencode-org-id"), "wrk_test")
  assert.equal(event.request.headers.get("x-opencode-session"), "ses_test")
  // 插件只换 body 里的模型名
  assert.equal(JSON.parse(await event.request.text()).model, "test-free")
})

test("separate provider: real gateway shape — prefixed baseURL and org header land in the provider entry", async (t) => {
  const { providerEditorCalls } = await isolate(t, {
    config: { providerID: "free-rotate", autoModelID: "fr-auto" },
    models: [model("test-free")],
    // 真实 opencode 网关的形状：baseURL 带 /inference/openai/v1 前缀，认证头在 provider 顶层
    providerInfo: {
      data: {
        settings: { baseURL: "https://opencode.ai/inference/openai/v1" },
        headers: { "x-opencode-org-id": "wrk_test123" },
      },
    },
  }).start()

  const fr = providerEditorCalls.find(p => p.id === "free-rotate")
  assert.equal(fr.settings.baseURL, "https://opencode.ai/inference/openai/v1")
  assert.deepEqual(fr.headers, { "x-opencode-org-id": "wrk_test123" })
  assert.equal(fr.integrationID, "opencode")
})

test("separate provider: falls back to opencode when providerID not set", async (t) => {
  const { providerEditorCalls } = await isolate(t, {
    config: { autoModelID: "fr-auto" },
    models: [model("test-free")],
  }).start()

  // Should NOT create separate provider
  assert.equal(providerEditorCalls.find(p => p.id === "free-rotate"), undefined)
})

test("separate provider: no baseURL -> falls back to legacy registration (aliases stay functional)", async (t) => {
  const iso = isolate(t, {
    config: { providerID: "free-rotate", autoModelID: "fr-auto" },
    models: [model("test-free")],
    providerSettings: {}, // 目标没暴露 baseURL
  })
  const { hooks, providerEditorCalls, modelTransformCalls } = await iso.start()

  // 不创建指向未知 endpoint 的独立 provider
  assert.equal(providerEditorCalls.find(p => p.id === "free-rotate"), undefined)
  // 别名挂回 opencode，功能保持可用
  const registered = await runModelTransform(modelTransformCalls, ["opencode"])
  assert.equal(registered.length, 1)
  assert.ok(registered.every(m => m.providerID === "opencode"))

  // 请求不再被合成错误短路
  const event = requestEvent("fallback")
  await hooks["http.request"](event)
  assert.equal(event.response, undefined)
  assert.equal(JSON.parse(await event.request.text()).model, "test-free")
})

test("separate provider: 403 RegionError cools the model as unavailable (no endless hard 403)", async (t) => {
  const iso = isolate(t, {
    config: { providerID: "free-rotate", autoModelID: "fr-auto" },
    models: [model("test-free")],
  })
  const { hooks, stateHome } = { ...iso, ...await iso.start() }

  const event = requestEvent("region-s")
  await hooks["http.request"](event)
  assert.equal(JSON.parse(await event.request.text()).model, "test-free")
  const regionBody = JSON.stringify({ type: "error", error: { type: "RegionError", message: "This model is not available in your country" } })
  await hooks["http.response"]({
    sessionID: "region-s",
    kind: "primary",
    response: new Response(regionBody, { status: 403, headers: { "content-type": "application/json" } }),
  })

  // 被地区限制的模型必须按 unavailable 冷却 + 记入历史（2h 垫底），而不是"client 错误不冷却"。
  const file = path.join(stateHome, "opencode", "free-rotate", "free-rotate.cooldowns.json")
  const state = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.equal(state.cooldowns?.["test-free"]?.reason, "model-unavailable", `cooldown state: ${JSON.stringify(state.cooldowns)}`)
  assert.ok(state.unavailableHistory?.["test-free"]?.count >= 1, "expected unavailable history entry")
})

test("separate provider: gateway headers persist across service instances (cache fallback)", async (t) => {
  const iso = isolate(t, {
    config: { providerID: "free-rotate", autoModelID: "fr-auto" },
    models: [model("test-free")],
    // 当前实例的 provider.get 只给了 baseURL、没有 headers（实测部分新起实例如此）。
    providerInfo: { data: { settings: { baseURL: "https://opencode.ai/inference/openai/v1" } } },
  })
  // 预置缓存文件，模拟长驻实例之前写入的网关头。
  const stateDir = path.join(iso.stateHome, "opencode", "free-rotate")
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(path.join(stateDir, "free-rotate.target-headers.json"), JSON.stringify({ headers: { "x-opencode-org-id": "wrk_cached" } }))
  const { providerEditorCalls } = await iso.start()

  // 缓存的网关头进入 provider 条目（否则宿主注入的官方认证缺少组织标识）
  const fr = providerEditorCalls.find(p => p.id === "free-rotate")
  assert.deepEqual(fr.headers, { "x-opencode-org-id": "wrk_cached" })
})
