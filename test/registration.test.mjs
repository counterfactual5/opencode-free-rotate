#!/usr/bin/env node
// 注册与安全回归测试：V2 model.transform 自注册、显式零价（全字段）、付费/Go/缺失
// 价格拒绝、图片/上下文过滤、gzip、失败关闭、冷却持久化、XDG 隔离与日志脱敏。
// 全部使用临时 HOME/XDG 目录和 mock ctx.model.list()，不联网、不调用真实模型，
// 不读取或修改用户真实的全局配置。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const pluginPath = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js")).href
const { default: plugin, isFreeModel, redactSecrets, resolveXdg, effectiveContext } = await import(pluginPath)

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

function isolate(t, { config, globalConfig, models = [], transform = "capture" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-reg-"))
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
  if (globalConfig) fs.writeFileSync(path.join(configHome, "opencode", "free-rotate.json"), globalConfig)

  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  const transformCalls = []
  const hooks = {}
  const ctx = {
    location: { directory: project },
    model: {
      list: async () => models,
    },
    event: { subscribe: async function* () {} },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn
      },
    },
  }
  if (transform !== null) {
    ctx.model.transform = async (callback) => {
      transformCalls.push(callback)
      if (typeof transform === "function") await transform(callback)
      return { dispose: async () => {} }
    }
  }

  const start = async () => {
    const dispose = await plugin.setup(ctx)
    return { ctx, hooks, transformCalls, dispose }
  }
  const stateDir = path.join(stateHome, "opencode", "free-rotate")
  return { root, home, configHome, stateHome, project, stateDir, ctx, hooks, transformCalls, start }
}

async function request(hooks, { sessionID = "s1", kind = "primary", body, gzip = false } = {}) {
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

const respond = (hooks, { sessionID = "s1", kind = "primary", status = 200, body = "ok", retryAfter } = {}) =>
  hooks["http.response"]({
    sessionID,
    kind,
    response: new Response(body, { status, headers: retryAfter ? { "retry-after": String(retryAfter) } : {} }),
  })

test("打包入口：main/exports 指向 src/index.js，仍保持 private", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"))
  assert.equal(pkg.private, true)
  assert.equal(pkg.type, "module")
  assert.equal(pkg.main, "./src/index.js")
  assert.deepEqual(pkg.exports, { ".": "./src/index.js" })
  assert.ok(pkg.files.includes("src/"))
  assert.equal(pkg.publishConfig, undefined)
})

test("注册：V2 model.transform 注册 opencode/free-rotate，不修改默认模型", async (t) => {
  const env = isolate(t, { models: [] })
  const live = await env.start()
  assert.equal(plugin.id, "local.free-rotate")
  assert.equal(live.transformCalls.length, 1)

  const updates = []
  let defaultTouched = false
  const editor = {
    provider: { get: (id) => (id === "opencode" ? { provider: { id: "opencode" }, models: new Map() } : undefined) },
    list: () => [],
    get: () => undefined,
    update: (providerID, modelID, update) => {
      const draft = {
        id: modelID,
        modelID,
        providerID,
        name: modelID,
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        variants: [],
        time: { released: 0 },
        cost: [],
        status: "active",
        enabled: true,
        limit: { context: 200_000, output: 32_000 },
      }
      update(draft)
      updates.push({ providerID, modelID, draft })
    },
    remove: () => {},
    default: {
      get: () => ({ providerID: "opencode", modelID: "someone-else" }),
      set: () => {
        defaultTouched = true
        throw new Error("must not change the default model")
      },
    },
  }
  live.transformCalls[0](editor)

  assert.equal(updates.length, 1)
  const [{ providerID, modelID, draft }] = updates
  assert.equal(providerID, "opencode")
  assert.equal(modelID, "free-rotate")
  assert.equal(draft.id, "free-rotate")
  assert.equal(draft.modelID, "free-rotate")
  assert.equal(draft.providerID, "opencode")
  assert.equal(draft.name, "Free Rotate")
  assert.equal(draft.status, "active")
  assert.equal(draft.enabled, true)
  assert.deepEqual(draft.capabilities, { tools: true, input: ["text", "image"], output: ["text"] })
  assert.deepEqual(draft.variants, [])
  assert.equal(typeof draft.time.released, "number")
  assert.deepEqual(draft.cost, [{ input: 0, output: 0, cache: { read: 0, write: 0 } }])
  // 只改 context；output 不动（保持 OpenCode/模型默认值，单次请求再 clamp 到所选模型）。
  assert.equal(draft.limit.context, 1_048_576)
  assert.equal(draft.limit.output, 32_000)
  assert.equal(defaultTouched, false)

  // provider 不存在时不应创建别名（避免注册到不可用 provider）。
  const absent = []
  live.transformCalls[0]({
    provider: { get: () => undefined },
    get: () => undefined,
    update: (...args) => absent.push(args),
  })
  assert.equal(absent.length, 0)

  // 已存在同名真实模型时绝不覆盖成零价别名。
  const shadowed = []
  live.transformCalls[0]({
    provider: { get: () => ({ provider: { id: "opencode" }, models: new Map() }) },
    get: () => model("free-rotate", { cost: [{ input: 5, output: 25, cache: { read: 1, write: 2 } }] }),
    update: (...args) => shadowed.push(args),
  })
  assert.equal(shadowed.length, 0)
  await live.dispose?.()
})

test("注册：缺少 transform 或 transform 抛错时 setup 仍可完成", async (t) => {
  const noTransform = isolate(t, { models: [], transform: null })
  await assert.doesNotReject(noTransform.start())

  const failing = isolate(t, {
    models: [],
    transform: async () => {
      throw new Error("upstream Authorization: Bearer sk-register-secret-123456")
    },
  })
  const live = await failing.start()
  const log = fs.readFileSync(path.join(failing.stateDir, "free-rotate.log"), "utf8")
  assert.match(log, /REGISTER_ERROR/)
  assert.doesNotMatch(log, /sk-register-secret/)
  assert.doesNotMatch(log, /Bearer sk-/)
  await live.dispose?.()
})

test("定价：所有已知免费字段必须显式为零，缺失/非零/付费渠道一律拒绝", () => {
  const base = model("explicit-free")
  assert.equal(isFreeModel(base, "free-rotate", []), true)

  const cases = {
    "missing input": model("x", { cost: [{ output: 0, cache: { read: 0, write: 0 } }] }),
    "missing output": model("x", { cost: [{ input: 0, cache: { read: 0, write: 0 } }] }),
    "missing cache": model("x", { cost: [{ input: 0, output: 0 }] }),
    "missing cache.read": model("x", { cost: [{ input: 0, output: 0, cache: { write: 0 } }] }),
    "missing cache.write": model("x", { cost: [{ input: 0, output: 0, cache: { read: 0 } }] }),
    "non-zero input": model("x", { cost: [{ input: 0.01, output: 0, cache: { read: 0, write: 0 } }] }),
    "non-zero output": model("x", { cost: [{ input: 0, output: 0.01, cache: { read: 0, write: 0 } }] }),
    "non-zero cache.read": model("x", { cost: [{ input: 0, output: 0, cache: { read: 0.01, write: 0 } }] }),
    "non-zero cache.write": model("x", { cost: [{ input: 0, output: 0, cache: { read: 0, write: 0.01 } }] }),
    "one paid tier": model("x", {
      cost: [
        { input: 0, output: 0, cache: { read: 0, write: 0 } },
        { input: 1, output: 1, cache: { read: 1, write: 1 } },
      ],
    }),
    "empty cost": model("x", { cost: [] }),
    "cost not an array": model("x", { cost: { input: 0, output: 0 } }),
    "string zero": model("x", { cost: [{ input: "0", output: 0, cache: { read: 0, write: 0 } }] }),
    "go subscription provider": model("x", { providerID: "opencode-go" }),
    "other provider": model("x", { providerID: "anthropic" }),
    "disabled": model("x", { enabled: false }),
    "missing enabled": (() => {
      const m = model("x")
      delete m.enabled
      return m
    })(),
    "missing id": (() => {
      const m = model("x")
      delete m.id
      return m
    })(),
    "inactive": model("x", { status: "deprecated" }),
    "self": model("free-rotate"),
    "excluded": model("x"),
  }
  for (const [name, candidate] of Object.entries(cases)) {
    const excluded = name === "excluded" ? ["x"] : []
    assert.equal(isFreeModel(candidate, "free-rotate", excluded), false, name)
  }
})

test("路由：只选显式免费的 opencode 模型，付费/Go/缺价模型不会被选中", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["paid", "go-model", "missing-cache", "explicit-free"] },
    models: [
      model("paid", { cost: [{ input: 1, output: 2, cache: { read: 0, write: 0 } }] }),
      model("go-model", { providerID: "opencode-go" }),
      model("missing-cache", { cost: [{ input: 0, output: 0 }] }),
      model("explicit-free"),
      model("free-rotate"),
    ],
  })
  const live = await env.start()
  const result = await request(live.hooks)
  assert.equal(result.body.model, "explicit-free")
  await respond(live.hooks)
  await live.dispose?.()
})

test("图片：有视觉免费模型时只发给视觉模型；没有则失败关闭", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["text-only", "vision-free"] },
    models: [model("text-only"), model("vision-free", { capabilities: { input: ["text", "image"] } })],
  })
  const live = await env.start()
  const imageBody = {
    model: "free-rotate",
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,x" } }] }],
  }
  const image = await request(live.hooks, { sessionID: "img", body: imageBody })
  assert.equal(image.body.model, "vision-free")
  await respond(live.hooks, { sessionID: "img" })
  await live.dispose?.()

  const noVision = isolate(t, {
    config: { explore: 0 },
    models: [model("text-only")],
  })
  const liveNoVision = await noVision.start()
  const blocked = await request(liveNoVision.hooks, { sessionID: "img2", body: imageBody })
  assert.equal(blocked.body.model, "free-rotate")
  await liveNoVision.dispose?.()
})

test("窗口：上下文不足的免费模型被过滤", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, contextReserve: 100, prefer: ["tiny-free", "big-free"] },
    models: [
      model("tiny-free", { limit: { context: 1_000, output: 1_000 } }),
      model("big-free", { limit: { context: 200_000, output: 32_000 } }),
    ],
  })
  const live = await env.start()
  const result = await request(live.hooks, {
    sessionID: "long",
    body: { model: "free-rotate", messages: [{ role: "user", content: "x".repeat(200_000) }] },
  })
  assert.equal(result.body.model, "big-free")
  await respond(live.hooks, { sessionID: "long" })
  await live.dispose?.()
})

test("gzip：解压请求体、改写模型并移除 content-encoding", async (t) => {
  const env = isolate(t, { config: { explore: 0 }, models: [model("gzip-free")] })
  const live = await env.start()
  const result = await request(live.hooks, {
    sessionID: "gz",
    gzip: true,
    body: { model: "free-rotate", messages: [{ role: "user", content: "hello" }], stream: true },
  })
  assert.equal(result.body.model, "gzip-free")
  assert.equal(result.body.stream_options?.include_usage, true)
  assert.equal(result.event.request.headers.get("content-encoding"), null)
  await respond(live.hooks, { sessionID: "gz" })
  await live.dispose?.()
})

test("冷却：429 FreeUsageLimit 写入 XDG state，重启后仍避开该模型", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "beta-free"], shortCooldownMs: 1_000, freeLimitCooldownMs: 60_000 },
    models: [model("alpha-free"), model("beta-free")],
  })
  let live = await env.start()
  const first = await request(live.hooks, { sessionID: "cool-1" })
  assert.equal(first.body.model, "alpha-free")
  await respond(live.hooks, { sessionID: "cool-1", status: 429, body: "FreeUsageLimit", retryAfter: 60 })

  const cooldownFile = path.join(env.stateDir, "free-rotate.cooldowns.json")
  const persisted = JSON.parse(fs.readFileSync(cooldownFile, "utf8"))
  assert.ok(persisted.cooldowns["alpha-free"].until > Date.now() + 30_000)
  assert.match(persisted.cooldowns["alpha-free"].reason, /FreeUsageLimit/)
  assert.equal((fs.statSync(cooldownFile).mode & 0o077), 0)

  await live.dispose?.()
  live = await env.start() // 模拟重启：只应从 state 文件恢复冷却
  const second = await request(live.hooks, { sessionID: "cool-2" })
  assert.equal(second.body.model, "beta-free")
  await respond(live.hooks, { sessionID: "cool-2" })
  await live.dispose?.()
})

test("失败关闭：目录错误/非数组/只剩付费模型时保持原模型不变", async (t) => {
  const env = isolate(t, { config: { explore: 0 }, models: [] })
  const live = await env.start()

  env.ctx.model.list = async () => {
    throw new Error("catalog unavailable")
  }
  const threw = await request(live.hooks, { sessionID: "err" })
  assert.equal(threw.body.model, "free-rotate")

  env.ctx.model.list = async () => ({ unexpected: true })
  const invalid = await request(live.hooks, { sessionID: "invalid" })
  assert.equal(invalid.body.model, "free-rotate")

  env.ctx.model.list = async () => [
    model("paid-only", { cost: [{ input: 1, output: 1, cache: { read: 1, write: 1 } }] }),
    model("free-rotate"),
  ]
  const paid = await request(live.hooks, { sessionID: "paid" })
  assert.equal(paid.body.model, "free-rotate")

  env.ctx.model.list = async () => []
  const empty = await request(live.hooks, { sessionID: "empty" })
  assert.equal(empty.body.model, "free-rotate")
  await live.dispose?.()
})

test("请求安全：非 POST、非虚拟模型、坏 JSON 都不改写请求", async (t) => {
  const env = isolate(t, { config: { explore: 0 }, models: [model("free")] })
  const live = await env.start()

  const getEvent = { request: new Request("http://localhost/v1/models", { method: "GET" }), sessionID: "get", kind: "primary" }
  await live.hooks["http.request"](getEvent)
  assert.equal(getEvent.request.method, "GET")

  const other = await request(live.hooks, {
    sessionID: "other",
    body: { model: "some-other-model", messages: [{ role: "user", content: "hi" }] },
  })
  assert.equal(other.body.model, "some-other-model")

  const badEvent = {
    request: new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    }),
    sessionID: "bad",
    kind: "primary",
  }
  await live.hooks["http.request"](badEvent)
  assert.equal(await badEvent.request.text(), "{not json")
  await live.dispose?.()
})

test("XDG 与日志：不写全局 config、不记录 session/偏好、错误信息脱敏", async (t) => {
  const globalConfig = JSON.stringify({ prefer: ["private-prefer-model"], autoModelID: "free-rotate" })
  const env = isolate(t, { globalConfig, models: [] })

  // 目录在 setup 时就会拉一次；让它在启动阶段直接抛错，覆盖"错误信息必须脱敏"的路径。
  const secret = "sk-live-abcdefghijklmnop"
  env.ctx.model.list = async () => {
    throw new Error(`Authorization: Bearer ${secret} api_key=also-secret token=hidden`)
  }
  const live = await env.start()
  const result = await request(live.hooks, { sessionID: "private-session-id", body: { model: "free-rotate", messages: [] } })
  assert.equal(result.body.model, "free-rotate")

  assert.equal(fs.readFileSync(path.join(env.configHome, "opencode", "free-rotate.json"), "utf8"), globalConfig)
  assert.equal(fs.existsSync(path.join(env.configHome, "opencode", "free-rotate.log")), false)
  assert.equal(fs.existsSync(path.join(env.configHome, "opencode", "free-rotate.cooldowns.json")), false)

  const logFile = path.join(env.stateDir, "free-rotate.log")
  const log = fs.readFileSync(logFile, "utf8")
  assert.doesNotMatch(log, new RegExp(secret))
  assert.doesNotMatch(log, /also-secret|hidden/)
  assert.doesNotMatch(log, /Bearer sk-/)
  assert.match(log, /\[redacted\]/)
  assert.doesNotMatch(log, /private-session-id/)
  assert.doesNotMatch(log, /private-prefer-model/)
  assert.equal((fs.statSync(logFile).mode & 0o077), 0)

  // XDG 必须是绝对路径；相对路径按规范忽略并回退。
  assert.equal(resolveXdg("/tmp/xdg", "/fallback"), "/tmp/xdg")
  assert.equal(resolveXdg("relative", "/fallback"), "/fallback")
  assert.equal(resolveXdg(undefined, "/fallback"), "/fallback")

  // 脱敏器本身也不会漏掉常见凭据形态。
  const redacted = redactSecrets(`Bearer ${secret} api_key=abc123 password: hunter2 sk-zzzzzzzzzzzz`)
  assert.doesNotMatch(redacted, new RegExp(secret))
  assert.doesNotMatch(redacted, /abc123|hunter2|sk-zzzzzzzzzzzz/)
  await live.dispose?.()
})

const waitFor = async (fn, ms = 2_000) => {
  const start = Date.now()
  while (!fn() && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 10))
}

test("窗口上限：context 取可用池最大值并封顶，没有可用模型时用配置上限", () => {
  const catalog = [
    { id: "big", context: 1_000_000, output: 64_000 },
    { id: "small", context: 200_000, output: 8_000 },
    { id: "unknown", context: null, output: null },
  ]
  // output 不在这里维护：单次请求的输出 clamp 到所选模型自己的 output。
  assert.equal(effectiveContext(catalog, new Map(), 1_000, { context: 1_048_576 }), 1_000_000)
  // 1M 模型冷却中 → 用当前可用的最大 context
  const cooling = new Map([["big", { until: 2_000 }]])
  assert.equal(effectiveContext(catalog, cooling, 1_000, { context: 1_048_576 }), 200_000)
  // 冷却到期 → 恢复
  assert.equal(effectiveContext(catalog, cooling, 2_001, { context: 1_048_576 }), 1_000_000)
  // 用户上限封顶
  assert.equal(effectiveContext(catalog, new Map(), 1_000, { context: 500_000 }), 500_000)
  // 没有可用模型（目录空 / 全部冷却 / 目录未知）→ 直接用上限，不编造数字
  assert.equal(effectiveContext([], new Map(), 1_000, { context: 700_000 }), 700_000)
  assert.equal(effectiveContext(null, new Map(), 1_000, { context: 700_000 }), 700_000)
  const allCooling = new Map([["big", { until: 9_999 }], ["small", { until: 9_999 }]])
  assert.equal(effectiveContext(catalog, allCooling, 1_000, { context: 700_000 }), 700_000)
  // 非法上限回退到默认
  assert.equal(effectiveContext(catalog, new Map(), 1_000, { context: "x" }), 1_000_000)
  assert.equal(effectiveContext(catalog, new Map(), 1_000, {}), 1_000_000)
})

test("注册：transform 回调在 setup 期间被同步调用也不崩（TDZ 回归）", async (t) => {
  const updates = []
  const editor = {
    provider: { get: () => ({ provider: { id: "opencode" }, models: new Map() }) },
    get: () => undefined,
    update: (_providerID, _modelID, fn) => {
      const draft = {}
      fn(draft)
      updates.push(draft)
    },
  }
  // 真实实现可能在 await 期间同步调用回调；此时目录还没拉取，必须安全回退到上限。
  const env = isolate(t, {
    models: [model("big-free", { limit: { context: 1_000_000, output: 64_000 } })],
    transform: async (callback) => callback(editor),
  })
  const live = await env.start()
  assert.equal(updates.length, 1)
  // setup 期间目录还没拉取，context 落回上限；output 不再被插件改写。
  assert.equal(updates[0].limit?.context, 1_048_576)
  const log = fs.readFileSync(path.join(env.stateDir, "free-rotate.log"), "utf8")
  assert.doesNotMatch(log, /REGISTER_ERROR/)
  assert.match(log, /REGISTER_OK/)
  await live.dispose?.()
})

test("窗口：上报值跟随可用池变化，且只在变化时才 reload", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["big-free", "small-free"], shortCooldownMs: 300 },
    models: [
      model("big-free", { limit: { context: 1_000_000, output: 64_000 } }),
      model("small-free", { limit: { context: 200_000, output: 8_000 } }),
    ],
  })
  const drafts = []
  const editor = {
    provider: { get: () => ({ provider: { id: "opencode" }, models: new Map() }) },
    get: () => undefined,
    update: (_providerID, _modelID, fn) => {
      const draft = {}
      fn(draft)
      drafts.push(draft.limit)
    },
  }
  let reloads = 0
  // 模拟 OpenCode：reload() 重放所有 transform 回调。
  env.ctx.model.reload = async () => {
    reloads++
    for (const cb of env.transformCalls) cb(editor)
  }
  const live = await env.start()
  await waitFor(() => reloads === 1)
  assert.equal(reloads, 1) // 启动拉目录后同步了一次窗口
  assert.equal(drafts.at(-1)?.context, 1_000_000)

  // 窗口没变的请求不应触发 reload
  const first = await request(live.hooks, { sessionID: "w1" })
  assert.equal(first.body.model, "big-free")
  await respond(live.hooks, { sessionID: "w1" })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(reloads, 1)

  // big-free 429 → context 降到当前可用的最大值，并 reload
  const second = await request(live.hooks, { sessionID: "w2" })
  assert.equal(second.body.model, "big-free")
  await respond(live.hooks, { sessionID: "w2", status: 429, body: "slow down" })
  await waitFor(() => reloads === 2)
  assert.equal(reloads, 2)
  assert.equal(drafts.at(-1)?.context, 200_000)

  // 冷却到期（定时器）→ context 恢复并 reload
  await waitFor(() => reloads === 3)
  assert.equal(reloads, 3)
  assert.equal(drafts.at(-1)?.context, 1_000_000)
  await live.dispose?.()
})

test("窗口：项目 contextLimit 确实限制注册的上下文", async (t) => {
  const env = isolate(t, { config: { contextLimit: 100_000 }, models: [model("big", { limit: { context: 1_000_000, output: 32_000 } })] })
  const live = await env.start()
  let limit
  live.transformCalls[0]({
    provider: { get: () => ({}) }, get: () => undefined,
    update: (_provider, _id, fn) => { const draft = { limit: { output: 32_000 } }; fn(draft); limit = draft.limit },
  })
  assert.equal(limit.context, 100_000)
  assert.equal(limit.output, 32_000)
  await live.dispose?.()
})

test("输出：仅缩小超过选中模型上限的请求值", async (t) => {
  const env = isolate(t, { config: { explore: 0 }, models: [model("free", { limit: { context: 200_000, output: 8_000 } })] })
  const live = await env.start()
  const body = { model: "free-rotate", messages: [], max_tokens: 20_000, max_completion_tokens: 4_000 }
  const result = await request(live.hooks, { body })
  assert.equal(result.body.max_tokens, 8_000)
  assert.equal(result.body.max_completion_tokens, 4_000)
  assert.equal(result.body.max_output_tokens, undefined)
  await live.dispose?.()
})
