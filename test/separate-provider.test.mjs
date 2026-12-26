#!/usr/bin/env node
// 独立 provider 测试：验证 taskfit 同款模式下的 provider 分离、URL 重写和 hook 注册。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const pluginPath = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js")).href
const { default: plugin } = await import(pluginPath)

// 内部重试会走 fetch（默认 providerSettings 指向 opencode.ai）：打桩杜绝真实网络请求。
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
  const modelEditorCalls = []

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

test("separate provider: providerID creates independent provider", async (t) => {
  const { ctx, providerCalls, providerEditorCalls } = await isolate(t, {
    config: { providerID: "free-rotate", autoModelID: "fr-auto" },
    models: [model("test-free")],
  }).start()

  // Should fetch opencode settings for redirect
  assert.ok(providerCalls.some(c => c.providerID === "opencode"))
  
  // Should create separate provider
  assert.ok(providerEditorCalls.some(p => p.id === "free-rotate"))
  const frProvider = providerEditorCalls.find(p => p.id === "free-rotate")
  assert.equal(frProvider?.name, "Free Rotate")
  assert.equal(frProvider?.settings?.baseURL, "http://127.0.0.1:1/v1")
})

test("separate provider: models registered under separate provider", async (t) => {
  const { ctx, modelTransformCalls } = await isolate(t, {
    config: { providerID: "free-rotate", aliases: [{ id: "fr-auto" }, { id: "fr-200k", context: 200000 }] },
    models: [model("test-free")],
  }).start()

  assert.ok(modelTransformCalls.length > 0)
  
  // Execute the transform to see what gets registered
  const registered = []
  await modelTransformCalls[0]({
    provider: {
      get: (id) => id === "free-rotate" ? {} : undefined,
    },
    get: (provider, id) => registered.find(m => m.providerID === provider && m.id === id),
    update: (provider, id, fn) => {
      const m = { id, providerID: provider }
      fn(m)
      registered.push(m)
    },
  })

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

  // Hooks should be registered (we can't easily check the providerID option here,
  // but we can verify the hooks exist and function)
  assert.ok(hooks["http.request"])
  assert.ok(hooks["http.response"])
  assert.ok(hooks["retry"])
})

test("separate provider: URL rewriting redirects to opencode endpoint", async (t) => {
  const { ctx, hooks } = await isolate(t, {
    config: { providerID: "free-rotate", autoModelID: "fr-auto" },
    models: [model("test-free")],
    providerSettings: { baseURL: "https://opencode.ai/v1", apiKey: "test-key" },
  }).start()

  // Simulate a request to the separate provider
  const originalUrl = "http://127.0.0.1:1/v1/chat/completions"
  const body = { model: "fr-auto", messages: [{ role: "user", content: "test" }] }
  
  const event = {
    sessionID: "test-session",
    kind: "primary",
    model: { variant: null },
    request: new Request(originalUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  }

  await hooks["http.request"](event)

  // The request should be rewritten to opencode endpoint
  assert.ok(event.request)
  const newUrl = event.request.url
  console.log("Original URL:", originalUrl)
  console.log("New URL:", newUrl)
  console.log("Headers:", Object.fromEntries(event.request.headers.entries()))
  assert.ok(newUrl.startsWith("https://opencode.ai/v1/"), `Expected URL to start with https://opencode.ai/v1/ but got: ${newUrl}`)
  
  // Should have authorization header
  const auth = event.request.headers.get("authorization")
  assert.equal(auth, "Bearer test-key")
})

test("separate provider: real gateway shape — path prefix preserved, org header copied, no bearer", async (t) => {
  // 真实 opencode 网关的形状（实测）：baseURL 带 /inference/openai/v1 前缀、
  // 认证靠 settings.headers 里的 x-opencode-org-id、没有 apiKey，
  // 且带宿主 Bearer key 会 401。
  const { hooks } = await isolate(t, {
    config: { providerID: "free-rotate", autoModelID: "fr-auto" },
    models: [model("test-free")],
    providerInfo: {
      data: {
        settings: { baseURL: "https://opencode.ai/inference/openai/v1" },
        headers: { "x-opencode-org-id": "wrk_test123" },
      },
    },
  }).start()

  const body = { model: "fr-auto", messages: [{ role: "user", content: "test" }] }
  const event = {
    sessionID: "test-session",
    kind: "primary",
    model: { variant: null },
    request: new Request("http://127.0.0.1:1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer host-session-key" },
      body: JSON.stringify(body),
    }),
  }

  await hooks["http.request"](event)

  assert.ok(event.request)
  const newUrl = event.request.url
  assert.equal(
    newUrl,
    "https://opencode.ai/inference/openai/v1/chat/completions",
    `expected full base path preserved, got: ${newUrl}`,
  )
  // 网关认证头必须原样带上
  assert.equal(event.request.headers.get("x-opencode-org-id"), "wrk_test123")
  // 无 apiKey 时必须清掉宿主旧凭据（实测带 Bearer 会 401）
  assert.equal(event.request.headers.get("authorization"), null)
})

test("separate provider: falls back to opencode when providerID not set", async (t) => {
  const { ctx, providerEditorCalls } = await isolate(t, {
    config: { autoModelID: "fr-auto" },
    models: [model("test-free")],
  }).start()

  // Should NOT create separate provider
  assert.equal(providerEditorCalls.find(p => p.id === "free-rotate"), undefined)
})

test("separate provider: no reachable target -> fail fast with clear error", async (t) => {
  const { hooks } = await isolate(t, {
    config: { providerID: "free-rotate", autoModelID: "fr-auto" },
    models: [model("test-free")],
    providerSettings: {}, // no baseURL -> redirect target unavailable
  }).start()

  const body = { model: "fr-auto", messages: [{ role: "user", content: "test" }] }
  const event = {
    sessionID: "test-session",
    kind: "primary",
    model: { variant: null },
    request: new Request("http://127.0.0.1:1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  }

  await hooks["http.request"](event)

  // Should short-circuit with a synthesized error, not redirect to the dead placeholder
  assert.ok(event.response, "expected a synthesized response")
  assert.equal(event.response.status, 400)
  const text = await event.response.text()
  assert.ok(/no reachable target|no reachable/i.test(text), `expected unreachable message, got: ${text}`)
})

test("separate provider: 403 RegionError cools the model as unavailable (no endless hard 403)", async (t) => {
  const iso = isolate(t, {
    config: { providerID: "free-rotate", autoModelID: "fr-auto" },
    models: [model("test-free")],
  })
  const { hooks, stateHome } = { ...iso, ...await iso.start() }

  const body = { model: "fr-auto", messages: [{ role: "user", content: "test" }] }
  const event = {
    sessionID: "region-s",
    kind: "primary",
    model: { variant: null },
    request: new Request("http://127.0.0.1:1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  }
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

test("separate provider: gateway auth headers persist across service instances (cache fallback)", async (t) => {
  const iso = isolate(t, {
    config: { providerID: "free-rotate", autoModelID: "fr-auto" },
    models: [model("test-free")],
    // 当前实例的 provider.get 只给了 baseURL、没有 headers（实测部分新起实例如此）。
    providerInfo: { data: { settings: { baseURL: "https://opencode.ai/inference/openai/v1" } } },
  })
  // 预置缓存文件，模拟长驻实例之前写入的网关认证头。
  const stateDir = path.join(iso.stateHome, "opencode", "free-rotate")
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(path.join(stateDir, "free-rotate.target-headers.json"), JSON.stringify({ headers: { "x-opencode-org-id": "wrk_cached" } }))
  const { hooks } = await iso.start()

  const body = { model: "fr-auto", messages: [{ role: "user", content: "test" }] }
  const event = {
    sessionID: "cache-s",
    kind: "primary",
    model: { variant: null },
    request: new Request("http://127.0.0.1:1/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer host-key" },
      body: JSON.stringify(body),
    }),
  }
  await hooks["http.request"](event)
  assert.equal(event.request.url, "https://opencode.ai/inference/openai/v1/chat/completions")
  // 缓存的网关认证头被带上，宿主旧凭据被清掉。
  assert.equal(event.request.headers.get("x-opencode-org-id"), "wrk_cached")
  assert.equal(event.request.headers.get("authorization"), null)
})