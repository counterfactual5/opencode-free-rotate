import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// File-level isolation: ensure tests never touch real state.
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-multi-alias-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-multi-alias-fileguard", "home")
fs.mkdirSync(process.env.HOME, { recursive: true })

const pluginPath = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js")).href
const { default: plugin, isFreeModel } = await import(pluginPath)

const model = (id, { context = 200_000, output = 32_000, input = ["text"] } = {}) => ({
  id,
  providerID: "opencode",
  enabled: true,
  status: "active",
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  limit: { context, output },
  capabilities: { input },
})

function isolate(t, { config = {}, models = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-multi-alias-"))
  const home = path.join(root, "home")
  const configHome = path.join(root, "xdg-config")
  const stateHome = path.join(root, "xdg-state")
  const project = path.join(root, "project")
  fs.mkdirSync(path.join(configHome, "opencode"), { recursive: true })
  fs.mkdirSync(path.join(project, ".opencode"), { recursive: true })
  fs.mkdirSync(home, { recursive: true })
  const previous = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME }
  process.env.HOME = home
  process.env.XDG_CONFIG_HOME = configHome
  process.env.XDG_STATE_HOME = stateHome
  fs.writeFileSync(path.join(project, ".opencode", "free-rotate.json"), JSON.stringify({ prefer: models.map((m) => m.id), retryDelayMs: 7, ...config }))
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  const hooks = {}
  const ctx = {
    location: { directory: project },
    model: { list: async () => models, transform: undefined },
    event: { subscribe: async function* () {} },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn
      },
    },
  }
  const stateDir = path.join(stateHome, "opencode", "free-rotate")
  const logFile = path.join(stateDir, "free-rotate.log")
  const start = async () => {
    const dispose = await plugin.setup(ctx)
    return { hooks, dispose }
  }
  return { root, project, stateDir, logFile, hooks, ctx, start }
}

async function request(hooks, { sessionID = "s1", kind = "primary", body } = {}) {
  const event = { request: new Request("http://localhost/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? { model: "free-rotate", messages: [{ role: "user", content: "hi" }] }) }), sessionID, kind }
  await hooks["http.request"](event)
  return event
}
const picked = async (event) => JSON.parse(await event.request.text()).model
const logText = (env) => fs.readFileSync(env.logFile, "utf8")

test("multi-alias: default single-alias registration", async (t) => {
  const env = isolate(t, { models: [model("a-free")] })
  let captured = null
  env.ctx.model.transform = async (cb) => {
    captured = cb
    // Apply the callback so registration runs.
    const editor = {
      provider: { get: (id) => (id === "opencode" ? {} : undefined) },
      get: () => undefined,
      update: () => {},
    }
    cb(editor)
  }
  const live = await env.start()
  assert.ok(captured, "transform callback captured")
  // Default: single alias "free-rotate" with no explicit context.
  const log = logText(env)
  assert.match(log, /REGISTER_OK free-rotate/)
  assert.ok(!/free-rotate-200k/.test(log), "no 200k alias in default config")
  await live.dispose?.()
})

test("multi-alias: two aliases registered with correct names and limits", async (t) => {
  const env = isolate(t, {
    models: [model("a-free", { context: 1_048_576 }), model("b-free", { context: 200_000 })],
    config: {
      aliases: [
        { id: "free-rotate", context: null },
        { id: "free-rotate-200k", context: 200_000 },
      ],
    },
  })
  const registered = []
  env.ctx.model.transform = async (cb) => {
    const editor = {
      provider: { get: (id) => (id === "opencode" ? {} : undefined) },
      get: () => undefined,
      update: (pid, mid, fn) => {
        const draft = {}
        fn(draft)
        registered.push({ pid, mid, draft })
      },
    }
    cb(editor)
  }
  const live = await env.start()
  const log = logText(env)
  assert.match(log, /REGISTER_OK free-rotate,free-rotate-200k/)
  assert.equal(registered.length, 2, "two aliases registered")
  assert.equal(registered[0].mid, "free-rotate")
  assert.equal(registered[0].draft.name, "Free Rotate", "default alias name")
  assert.equal(registered[0].draft.limit.context, 1_048_576, "default alias uses pool max")
  assert.equal(registered[1].mid, "free-rotate-200k")
  assert.equal(registered[1].draft.name, "Free Rotate 200K", "200k alias name")
  assert.equal(registered[1].draft.limit.context, 200_000, "200k alias uses declared limit")
  await live.dispose?.()
})

test("multi-alias: 200k alias routes with capped threshold", async (t) => {
  // Pool: 200K models only. 200k alias should still route them.
  const env = isolate(t, {
    models: [model("small-free", { context: 200_000 })],
    config: {
      aliases: [{ id: "free-rotate" }, { id: "free-rotate-200k", context: 200_000 }],
      contextReserve: 32_000,
    },
  })
  const live = await env.start()
  // Request through 200k alias: need=1, threshold=min(1+32000, 200000)=32001, model has 200K → fits.
  const event = await request(live.hooks, { sessionID: "200k", body: { model: "free-rotate-200k", messages: [{ role: "user", content: "hi" }] } })
  assert.equal(await picked(event), "small-free", "200k alias routes to 200K model")
  await live.dispose?.()
})

test("multi-alias: 200k alias overflow when request exceeds cap", async (t) => {
  // Pool: only 200K models. 200k alias with a request that exceeds the cap.
  // For overflow, the request need must exceed 200K - 32K reserve = 168K,
  // so that need+reserve (capped at 200K) = 200K, which means no eligible model
  // has more than 200K context... actually the model has exactly 200K so
  // threshold = 200K and model.context = 200K passes (not <).
  //
  // To force overflow: use a model with 199_999 context, so m.context < threshold.
  const env = isolate(t, {
    models: [model("small-free", { context: 199_999 })],
    config: {
      aliases: [{ id: "free-rotate-200k", context: 200_000 }],
      contextReserve: 32_000,
    },
  })
  const live = await env.start()
  // 150K tokens → threshold = min(150K+32K, 200K) = 182K; model has 199999 → eligible
  // But 170K tokens → threshold = min(170K+32K, 200K) = 200K; model has 199999 < 200K → NOT eligible → overflow
  const bigText = "x".repeat(680_000) // ~170K tokens
  const event = await request(live.hooks, { sessionID: "overflow", body: { model: "free-rotate-200k", messages: [{ role: "user", content: bigText }] } })
  const log = logText(env)
  assert.match(log, /OVERFLOW/, "200k alias overflow triggers host compaction")
  await live.dispose?.()
})

test("multi-alias: internal retry preserves aliasContext", async (t) => {
  // Pool: 200K models. 200k alias. Internal retry should use same 200K cap.
  const env = isolate(t, {
    models: [
      model("a-free", { context: 200_000 }),
      model("b-free", { context: 200_000 }),
      model("c-free", { context: 200_000 }),
    ],
    config: {
      aliases: [{ id: "free-rotate-200k", context: 200_000 }],
      contextReserve: 32_000,
    },
  })
  // Scripted fetch: first call → 429 (b-free), second call → 200 (c-free).
  let callCount = 0
  globalThis.fetch = async () => {
    callCount++
    if (callCount === 1) {
      return new Response(JSON.stringify({ error: { message: "Free usage limit reached" } }), { status: 429 })
    }
    return new Response("ok", { status: 200 })
  }
  const live = await env.start()
  const event = await request(live.hooks, { sessionID: "retry", body: { model: "free-rotate-200k", messages: [{ role: "user", content: "hi" }] } })
  // a-free is picked first, cooled by http.response; internal retry walks b-free (429) then c-free (200).
  await live.hooks["http.response"]({ sessionID: "retry", kind: "primary", response: new Response(JSON.stringify({ error: { message: "Free usage limit reached" } }), { status: 429 }), request: event.request })
  const log = logText(env)
  assert.match(log, /INTERNAL_RETRY_OK/, "internal retry succeeded")
  assert.ok(callCount >= 2, `fetch called at least twice (got ${callCount})`)
  globalThis.fetch = async () => { throw new TypeError("fetch failed") }
  await live.dispose?.()
})

test("multi-alias: shared cooldowns across aliases", async (t) => {
  // Both aliases share the same pool; cooldown on one affects the other.
  const env = isolate(t, {
    models: [model("a-free"), model("b-free")],
    config: {
      aliases: [{ id: "free-rotate" }, { id: "free-rotate-200k", context: 200_000 }],
    },
  })
  const live = await env.start()
  // Cool down "a-free" via first request, then verify second alias sees it.
  const event1 = await request(live.hooks, { sessionID: "s1", body: { model: "free-rotate", messages: [{ role: "user", content: "hi" }] } })
  const model1 = await picked(event1)
  // Simulate a failure to cool it.
  await live.hooks["http.response"]({ sessionID: "s1", kind: "primary", response: new Response(JSON.stringify({ error: { message: "Free usage limit reached" } }), { status: 429 }), request: event1.request })
  // Now request through 200k alias: should not pick the cooled model.
  const event2 = await request(live.hooks, { sessionID: "s2", body: { model: "free-rotate-200k", messages: [{ role: "user", content: "hi" }] } })
  const model2 = await picked(event2)
  assert.notEqual(model1, model2, "second alias avoids cooled model")
  await live.dispose?.()
})

test("multi-alias: isFreeModel accepts Set of alias IDs", () => {
  const base = { id: "test", providerID: "opencode", enabled: true, cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] }
  const aliasSet = new Set(["free-rotate", "free-rotate-200k"])
  assert.equal(isFreeModel(base, aliasSet, []), true, "non-alias model is free")
  base.id = "free-rotate"
  assert.equal(isFreeModel(base, aliasSet, []), false, "first alias excluded")
  base.id = "free-rotate-200k"
  assert.equal(isFreeModel(base, aliasSet, []), false, "second alias excluded")
  // Backward compat: string still works.
  base.id = "free-rotate"
  assert.equal(isFreeModel(base, "free-rotate", []), false, "string backward compat")
})

test("multi-alias: config normalization handles missing aliases gracefully", async (t) => {
  const env = isolate(t, { models: [model("a-free")] })
  let captured = null
  env.ctx.model.transform = async (cb) => {
    captured = cb
    const editor = {
      provider: { get: (id) => (id === "opencode" ? {} : undefined) },
      get: () => undefined,
      update: () => {},
    }
    cb(editor)
  }
  const live = await env.start()
  const log = logText(env)
  assert.match(log, /REGISTER_OK free-rotate/, "single alias registered by default")
  assert.ok(!/free-rotate-200k/.test(log), "no extra 200k alias")
  await live.dispose?.()
})