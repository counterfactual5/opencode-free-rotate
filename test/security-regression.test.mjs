#!/usr/bin/env node
// 安全回归：覆盖 review-d6 确认的发布阻断与次要缺陷。
// - 价格目录过期后拉取失败 => 失败关闭，不得沿用陈旧快照
// - 模型 image 能力严格确认；消息侧 file/image mime 与未知附件保守按视觉处理
// - 同 session/kind 并发请求错误归因不得误冷却其他模型（无可靠关联时保守处理）
// - 不可恢复 4xx 不冷却/不重试；429 遵守 Retry-After；全冷却失败关闭
// - 未知上下文窗口失败关闭；仅项目配置且无 XDG_STATE_HOME 时仍写 XDG state
// 全部使用临时 HOME/XDG 与 mock ctx.model.list()，不联网、不调用真实模型。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// 文件级兜底：整个测试进程的 XDG 状态都指向临时目录，任何未隔离的写入都绝不触碰真实状态。
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-sec-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-sec-fileguard", "home")
fs.mkdirSync(process.env.HOME, { recursive: true })

// 内部重试（v0.5.0）在测试里默认走"网络错误回退"：桩抛错 → 插件把原响应原样交回，
// 行为与 v0.4.x 一致；同时杜绝任何真实网络请求。
globalThis.fetch = async () => { throw new TypeError("fetch failed") }


const pluginPath = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js")).href
const { default: plugin, classifyProviderError, isContextOverflow, readCooldowns } = await import(pluginPath)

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

function isolate(t, { config = { explore: 0 }, models = [], stateEnv = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-sec-"))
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
  if (stateEnv) process.env.XDG_STATE_HOME = stateHome
  else delete process.env.XDG_STATE_HOME

  // 按 prefer 策略写的用例：显式固定，不随默认策略变化。
  fs.writeFileSync(path.join(project, ".opencode", "free-rotate.json"), JSON.stringify({ strategy: "prefer", ...config }))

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
  const stateDir = path.join(stateHome, "opencode", "free-rotate")
  const homeStateDir = path.join(home, ".local", "state", "opencode", "free-rotate")
  return { root, home, configHome, stateHome, project, stateDir, homeStateDir, ctx, hooks, start }
}

async function request(hooks, { sessionID = "s1", kind = "primary", body, requestID } = {}) {
  const payload = body ?? { model: "free-rotate", messages: [{ role: "user", content: "hello" }] }
  const event = {
    request: new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
    sessionID,
    kind,
    ...(requestID ? { requestID } : {}),
  }
  await hooks["http.request"](event)
  return { event, body: JSON.parse(await event.request.text()) }
}

const respond = (hooks, { sessionID = "s1", kind = "primary", status = 200, body = "ok", retryAfter, requestID } = {}) =>
  hooks["http.response"]({
    sessionID,
    kind,
    ...(requestID ? { requestID } : {}),
    response: new Response(body, { status, headers: retryAfter ? { "retry-after": String(retryAfter) } : {} }),
  })

const imageBody = (part = { type: "image_url", image_url: { url: "data:image/png;base64,x" } }) => ({
  model: "free-rotate",
  messages: [{ role: "user", content: [part] }],
})

// ---- 1. 陈旧价格目录必须失败关闭 ----
test("价格目录：快照过期后拉取失败不沿用旧价格", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, catalogTtlMs: 20, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "warm" })
  assert.equal(first.body.model, "alpha-free")
  await respond(live.hooks, { sessionID: "warm" })

  await new Promise((resolve) => setTimeout(resolve, 40))
  env.ctx.model.list = async () => {
    throw new Error("catalog unavailable")
  }
  const second = await request(live.hooks, { sessionID: "after-ttl" })
  assert.equal(second.body.model, "free-rotate", "stale pricing must not be reused")
  await live.dispose?.()
})

// ---- 2. 模型 image 能力必须严格确认 ----
test("图片能力：pdf/video 能力不当作 vision，只有 image 才可接收图片", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["pdf-free", "video-free", "image-free"] },
    models: [
      model("pdf-free", { capabilities: { input: ["text", "pdf"] } }),
      model("video-free", { capabilities: { input: ["text", "video"] } }),
      model("image-free", { capabilities: { input: ["text", "image"] } }),
    ],
  })
  const live = await env.start()
  const result = await request(live.hooks, { sessionID: "img", body: imageBody() })
  assert.equal(result.body.model, "image-free")
  await respond(live.hooks, { sessionID: "img" })
  await live.dispose?.()
})

test("图片识别：file + image/未知 mime 与未知附件保守按视觉处理；音频按能力优先降级", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["text-only", "vision-free"] },
    models: [model("text-only"), model("vision-free", { capabilities: { input: ["text", "image"] } })],
  })
  const live = await env.start()
  const visionParts = [
    { type: "file", mime: "image/png", data: "eA==" },
    { type: "file", mime: "application/octet-stream", data: "eA==" },
    { type: "file", filename: "upload.bin", data: "eA==" },
  ]
  for (const [index, part] of visionParts.entries()) {
    const sessionID = `file-${index}`
    const result = await request(live.hooks, { sessionID, body: imageBody(part) })
    assert.equal(result.body.model, "vision-free", `attachment ${index} must be treated as vision`)
    await respond(live.hooks, { sessionID })
  }
  // 音频不再是视觉硬闸门：池子里没有声明 audio 的模型时，降级发给普通模型并替换为说明。
  const audio = await request(live.hooks, { sessionID: "file-audio", body: imageBody({ type: "input_audio", input_audio: { data: "eA==", format: "wav" } }) })
  assert.equal(audio.body.model, "text-only", "audio degrades to any free model when none declares audio input")
  assert.match(audio.body.messages[0].content[0].text, /does not accept audio input/, "the audio part is replaced by an actionable note")
  await live.dispose?.()
})

test("图片 token：图片按真实数量级估算，不能绕过上下文过滤", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, contextReserve: 100 },
    models: [model("tiny-vision", { limit: { context: 3_000, output: 1_000 }, capabilities: { input: ["text", "image"] } })],
  })
  const live = await env.start()
  const result = await request(live.hooks, { sessionID: "tiny", body: imageBody() })
  assert.equal(result.body.model, "tiny-vision", "image must not bypass the token estimate; the small vision model is attempted for host compaction")
  await live.dispose?.()
})

// ---- 3. 并发归因 ----
test("并发：同 session/kind 两个在途请求失败时不得误冷却另一模型", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, contextReserve: 100, prefer: ["alpha-free", "vision-free"] },
    models: [model("alpha-free"), model("vision-free", { capabilities: { input: ["text", "image"] } })],
  })
  const live = await env.start()
  const a = await request(live.hooks, { sessionID: "concurrent" })
  assert.equal(a.body.model, "alpha-free")
  const b = await request(live.hooks, { sessionID: "concurrent", body: imageBody() })
  assert.equal(b.body.model, "vision-free")

  // 响应没有可靠请求 id；两条记录都在途，不能猜是哪一个失败。
  await respond(live.hooks, { sessionID: "concurrent", status: 429, body: "FreeUsageLimit", retryAfter: 60 })
  const cooled = readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json"))
  assert.equal(cooled.has("alpha-free"), false, "must not cool the other in-flight model")
  assert.equal(cooled.has("vision-free"), false, "must not guess the failing model")
  await live.dispose?.()
})

test("并发：唯一在途请求仍可归因并冷却", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, shortCooldownMs: 1_000, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "single" })
  assert.equal(first.body.model, "alpha-free")
  await respond(live.hooks, { sessionID: "single", status: 500 })
  assert.equal(readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).has("alpha-free"), true)
  await live.dispose?.()
})

test("并发：先成功后失败时仍能归因当前请求，不受旧成功窗口干扰", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, freeLimitCooldownMs: 60_000, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "seq" })
  assert.equal(first.body.model, "alpha-free")
  await respond(live.hooks, { sessionID: "seq" })
  const second = await request(live.hooks, { sessionID: "seq" })
  assert.equal(second.body.model, "alpha-free")
  await respond(live.hooks, { sessionID: "seq", status: 429, body: "FreeUsageLimit", retryAfter: 60 })
  assert.equal(
    readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).has("alpha-free"),
    true,
    "stale success window must not make the current failure ambiguous",
  )
  await live.dispose?.()

  // 成功响应后的流内报错仍由 retry hook 归因到刚成功的模型。
  const streamEnv = isolate(t, {
    config: { explore: 0, freeLimitCooldownMs: 60_000, prefer: ["gamma-free"] },
    models: [model("gamma-free")],
  })
  const streamLive = await streamEnv.start()
  const streamed = await request(streamLive.hooks, { sessionID: "stream" })
  assert.equal(streamed.body.model, "gamma-free")
  await respond(streamLive.hooks, { sessionID: "stream" })
  const retryEvent = {
    sessionID: "stream",
    kind: "primary",
    attempt: 1,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { status: 429, type: "rate-limit" },
  }
  await streamLive.hooks.retry(retryEvent)
  assert.equal(retryEvent.decision?.retry, true)
  assert.equal(readCooldowns(path.join(streamEnv.stateDir, "free-rotate.cooldowns.json")).has("gamma-free"), true)
  await streamLive.dispose?.()
})

// ---- 4. 4xx / 429 / 全冷却 ----
test("响应 4xx：不可恢复客户端错误不冷却模型", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, shortCooldownMs: 1_000, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "bad-request" })
  assert.equal(first.body.model, "alpha-free")
  await respond(live.hooks, { sessionID: "bad-request", status: 400, body: "invalid request" })
  assert.equal(readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).size, 0)

  const second = await request(live.hooks, { sessionID: "bad-request" })
  assert.equal(second.body.model, "beta-free", "a 400 rotates to the next model without cooling")
  await respond(live.hooks, { sessionID: "bad-request" })
  await live.dispose?.()
})

test("响应 429：普通 429 也遵守 Retry-After", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, shortCooldownMs: 1_000, freeLimitCooldownMs: 60_000, prefer: ["alpha-free"] },
    models: [model("alpha-free")],
  })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "limited" })
  assert.equal(first.body.model, "alpha-free")
  const before = Date.now()
  await respond(live.hooks, { sessionID: "limited", status: 429, body: "slow down", retryAfter: 30 })
  const rec = readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).get("alpha-free")
  assert.ok(rec, "429 must cool the model")
  assert.ok(rec.until > before + 20_000, `Retry-After must win over short cooldown, got ${rec.until - before}ms`)
  await live.dispose?.()
})

test("重试 4xx：不重试也不冷却；重试 429 按事件 kind 归因", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, shortCooldownMs: 1_000, freeLimitCooldownMs: 60_000, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "retry-4xx" })
  assert.equal(first.body.model, "alpha-free")
  const bad = {
    sessionID: "retry-4xx",
    kind: "primary",
    attempt: 1,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { status: 400, type: "invalid-request" },
  }
  await live.hooks.retry(bad)
  assert.notEqual(bad.decision?.retry, true, "non-recoverable 4xx must not be retried")
  assert.equal(readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).size, 0)

  const title = await request(live.hooks, { sessionID: "title-1", kind: "title" })
  assert.equal(title.body.model, "alpha-free")
  const titleRetry = {
    sessionID: "title-1",
    kind: "title",
    attempt: 1,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { status: 429, type: "rate-limit" },
  }
  await live.hooks.retry(titleRetry)
  assert.equal(titleRetry.decision?.retry, true)
  assert.equal(
    readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).has("alpha-free"),
    true,
    "retry must attribute by event.kind, not hardcoded primary",
  )
  await live.dispose?.()
})

test("全冷却：失败关闭，保持虚拟模型不发送给冷却中的模型", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, freeLimitCooldownMs: 60_000, prefer: ["alpha-free"] },
    models: [model("alpha-free")],
  })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "cool-1" })
  assert.equal(first.body.model, "alpha-free")
  await respond(live.hooks, { sessionID: "cool-1", status: 429, body: "FreeUsageLimit", retryAfter: 60 })

  const second = await request(live.hooks, { sessionID: "cool-2" })
  assert.equal(second.body.model, "free-rotate", "all-cooled pool must fail closed")
  await live.dispose?.()
})

// ---- 次要：未知窗口 / XDG ----
test("窗口：上下文未知的模型不被选中", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, contextReserve: 100, prefer: ["unknown-window", "big-free"] },
    models: [model("unknown-window", { limit: {} }), model("big-free", { limit: { context: 200_000, output: 32_000 } })],
  })
  const live = await env.start()
  const result = await request(live.hooks, { sessionID: "window" })
  assert.equal(result.body.model, "big-free")
  await respond(live.hooks, { sessionID: "window" })
  await live.dispose?.()

  const onlyUnknown = isolate(t, {
    config: { explore: 0, contextReserve: 100 },
    models: [model("unknown-only", { limit: {} })],
  })
  const liveUnknown = await onlyUnknown.start()
  const blocked = await request(liveUnknown.hooks, { sessionID: "window-2" })
  assert.equal(blocked.body.model, "free-rotate", "unknown context must fail closed")
  await liveUnknown.dispose?.()
})

test("XDG：仅项目配置且无 XDG_STATE_HOME 时不写项目目录", async (t) => {
  const env = isolate(t, { config: { explore: 0 }, models: [], stateEnv: false })
  const live = await env.start()
  assert.equal(fs.existsSync(path.join(env.project, ".opencode", "free-rotate.log")), false)
  assert.equal(fs.existsSync(path.join(env.project, ".opencode", "free-rotate.cooldowns.json")), false)
  assert.equal(fs.existsSync(path.join(env.homeStateDir, "free-rotate.log")), true)
  await live.dispose?.()
})

// ---- 6. 模型不可用：400 Model is unavailable => 冷却并切换下一个免费模型 ----
test("响应 400 Model is unavailable：冷却该模型并切换到下一个免费模型", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "beta-free"], unavailableCooldownMs: 5_000 },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "unavail-1" })
  assert.equal(first.body.model, "alpha-free")
  await respond(live.hooks, { sessionID: "unavail-1", status: 400, body: "Upstream request failed: Model is unavailable." })
  const cooled = readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json"))
  assert.equal(cooled.has("alpha-free"), true, "unavailable model must be cooled")
  const rec = cooled.get("alpha-free")
  assert.equal(rec.reason, "model-unavailable", "cooldown reason must be model-unavailable")
  assert.ok(rec.until > Date.now() + 1_000, `unavailable cooldown should be set, got ${rec.until - Date.now()}ms`)

  const second = await request(live.hooks, { sessionID: "unavail-2" })
  assert.equal(second.body.model, "beta-free", "must rotate to the next free model")
  await respond(live.hooks, { sessionID: "unavail-2" })
  await live.dispose?.()
})

test("响应 410 Model deprecated：冷却该模型并切换到下一个免费模型", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "beta-free"], unavailableCooldownMs: 5_000 },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "deprecated-1" })
  assert.equal(first.body.model, "alpha-free")
  await respond(live.hooks, {
    sessionID: "deprecated-1",
    status: 410,
    body: JSON.stringify({ error: { message: "Model alpha-free has been deprecated. Use beta-free instead." } }),
  })
  const cooled = readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json"))
  assert.equal(cooled.has("alpha-free"), true, "deprecated model must be cooled")
  assert.equal(cooled.get("alpha-free").reason, "model-unavailable")

  const second = await request(live.hooks, { sessionID: "deprecated-2" })
  assert.equal(second.body.model, "beta-free", "must rotate to the next free model")
  await respond(live.hooks, { sessionID: "deprecated-2" })
  await live.dispose?.()
})

test("分类器：只对精确的不可用消息生效", () => {
  assert.equal(classifyProviderError("Model is unavailable."), "model-unavailable")
  assert.equal(classifyProviderError("Upstream request failed: Model is unavailable."), "model-unavailable")
  assert.equal(classifyProviderError(JSON.stringify({ error: { message: "Model is unavailable." } })), "model-unavailable")
  assert.equal(classifyProviderError({ error: { message: "Model is unavailable." } }), "model-unavailable")
  assert.equal(classifyProviderError("Model tinsel-alpha-free has been deprecated. Use muse-ember-1.1-free instead."), "model-unavailable")
  assert.equal(classifyProviderError(JSON.stringify({ error: { message: "Model alpha-free has been deprecated. Use beta-free instead." } })), "model-unavailable")
  assert.equal(classifyProviderError("Bad Request"), "unknown")
  assert.equal(classifyProviderError("Model is unavailable due to bad input"), "unknown")
  assert.equal(classifyProviderError({ code: "model_unavailable" }), "unknown")
  assert.equal(classifyProviderError(null), "unknown")
})

test("响应 400 普通错误：不冷却，但换下一个模型", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "bad-1" })
  assert.equal(first.body.model, "alpha-free")
  await respond(live.hooks, { sessionID: "bad-1", status: 400, body: "invalid request" })
  assert.equal(readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).size, 0)

  const second = await request(live.hooks, { sessionID: "bad-1" })
  assert.equal(second.body.model, "beta-free", "a plain 400 rotates to the next model without cooling")
  await respond(live.hooks, { sessionID: "bad-1" })
  await live.dispose?.()
})

// 行为变更（原用例锁定的是“retry 先消费记录，响应再也无法归因”的旧限制）：
// 通用 400 不再消费在途记录；响应钩子读体后才决定是否冷却。
test("retry 先于响应且消息通用时：保留归因，响应读到具体文本后冷却（新行为）", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "order-1" })
  assert.equal(first.body.model, "alpha-free")

  const retryBeforeResponse = {
    sessionID: "order-1",
    kind: "primary",
    attempt: 1,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { status: 400, type: "invalid-request", message: "Bad Request" },
  }
  await live.hooks.retry(retryBeforeResponse)
  assert.notEqual(retryBeforeResponse.decision?.retry, true, "generic retry message must not trigger model-unavailable retry")
  assert.equal(retryBeforeResponse.decision, undefined, "generic 400 must not set a retry decision")
  assert.equal(readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).size, 0, "generic 400 cools nothing on its own")

  await respond(live.hooks, { sessionID: "order-1", status: 400, body: "Model is unavailable." })
  const cooled = readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json"))
  assert.equal(cooled.get("alpha-free")?.reason, "model-unavailable", "the response hook can still attribute the specific message")
  await live.dispose?.()
})

test("上下文：长对话限流后可切换到任何容量足够的模型", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, contextReserve: 100, prefer: ["huge-free", "mid-free", "small-free"] },
    models: [
      model("small-free", { limit: { context: 200_000, output: 32_000 } }),
      model("mid-free", { limit: { context: 262_144, output: 32_000 } }),
      model("huge-free", { limit: { context: 1_048_576, output: 131_072 } }),
    ],
  })
  const live = await env.start()
  // The current estimator counts four ASCII characters as one token: 220,000 tokens.
  const longBody = { model: "free-rotate", messages: [{ role: "user", content: "x".repeat(880_000) }] }
  const long = await request(live.hooks, { sessionID: "ctx-long", body: longBody })
  assert.equal(long.body.model, "huge-free")
  await respond(live.hooks, { sessionID: "ctx-long", status: 429, body: "FreeUsageLimit", retryAfter: 60 })

  const next = await request(live.hooks, { sessionID: "ctx-long", body: longBody })
  assert.equal(next.body.model, "mid-free", "an intermediate window that fits must remain eligible")
  await respond(live.hooks, { sessionID: "ctx-long", status: 429, body: "FreeUsageLimit", retryAfter: 60 })

  const blocked = await request(live.hooks, { sessionID: "ctx-long", body: longBody })
  assert.equal(blocked.body.model, "small-free", "host compaction gets a chance on the widest remaining model")
  const shortBody = { model: "free-rotate", messages: [{ role: "user", content: "hello" }] }
  const short = await request(live.hooks, { sessionID: "ctx-short", body: shortBody })
  assert.equal(short.body.model, "small-free", "short requests may use any available model that fits")
  await live.dispose?.()
})

test("上下文：按模型实际窗口与预留量判断边界", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, contextReserve: 100, prefer: ["exact-free", "larger-free"] },
    models: [
      model("exact-free", { limit: { context: 200_100, output: 32_000 } }),
      model("larger-free", { limit: { context: 300_000, output: 32_000 } }),
    ],
  })
  const live = await env.start()
  const body = (chars) => ({ model: "free-rotate", messages: [{ role: "user", content: "x".repeat(chars) }] })
  const exact = await request(live.hooks, { sessionID: "ctx-exact", body: body(800_000) })
  assert.equal(exact.body.model, "exact-free", "a window equal to estimated input plus reserve fits")
  const overflow = await request(live.hooks, { sessionID: "ctx-over", body: body(800_004) })
  assert.equal(overflow.body.model, "larger-free", "one extra estimated token requires a larger fitting window")
  await live.dispose?.()
})

test("上下文溢出：没有装得下的模型时交给最宽模型触发宿主的压缩恢复", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, contextReserve: 100, prefer: ["big-free", "small-free"] },
    models: [
      model("big-free", { limit: { context: 100_000, output: 32_000 } }),
      model("small-free", { limit: { context: 16_000, output: 8_000 } }),
    ],
  })
  const live = await env.start()
  // 600k ASCII chars ≈ 150k estimated tokens: neither window fits.
  const body = { model: "free-rotate", messages: [{ role: "user", content: "x".repeat(600_000) }] }
  const first = await request(live.hooks, { sessionID: "overflow-1", body })
  assert.equal(first.body.model, "big-free", "widest available window wins the overflow attempt")
  await respond(live.hooks, { sessionID: "overflow-1", status: 429, body: "FreeUsageLimit", retryAfter: 60 })
  const next = await request(live.hooks, { sessionID: "overflow-1", body })
  assert.equal(next.body.model, "small-free", "must attempt the widest remaining model for host compaction")
  await live.dispose?.()
})

test("上下文溢出：400 超长不冷却模型，压缩由宿主处理", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, contextReserve: 100, prefer: ["small-free", "big-free"] },
    models: [model("small-free", { limit: { context: 16_000, output: 8_000 } })],
  })
  const live = await env.start()
  const body = { model: "free-rotate", messages: [{ role: "user", content: "x".repeat(80_000) }] }
  const first = await request(live.hooks, { sessionID: "overflow-2", body })
  assert.equal(first.body.model, "small-free")
  await respond(live.hooks, {
    sessionID: "overflow-2",
    status: 400,
    body: "This model's maximum context length is 12000 tokens. However, your messages resulted in 25000 tokens.",
  })
  const again = await request(live.hooks, { sessionID: "overflow-2b", body })
  assert.equal(again.body.model, "small-free", "context overflow must not cool the model")
  assert.equal(isContextOverflow("maximum context length exceeded"), true)
  assert.equal(isContextOverflow("context_length_exceeded"), true)
  assert.equal(isContextOverflow("free usage limit reached"), false)
  assert.equal(isContextOverflow("Model is unavailable."), false)
  await live.dispose?.()
})

test("上下文溢出：图片请求没有视觉模型时仍失败关闭", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, contextReserve: 100, prefer: ["text-free"] },
    models: [model("text-free", { limit: { context: 200_000, output: 32_000 } })],
  })
  const live = await env.start()
  const result = await request(live.hooks, { sessionID: "overflow-img", body: imageBody() })
  assert.equal(result.body.model, "free-rotate", "text-only models must never receive an image request")
  await live.dispose?.()
})

// 网关对部分模型的额度耗尽返回 400 + "Free usage limit reached"（实测 iceman-free），
// 而不是 429。它必须和 429 一样按额度耗尽处理，否则该模型每轮都会被再探一次。
const FREE_LIMIT_400 = "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models."

test("响应 400 Free usage limit：按额度耗尽冷却并轮换（不是泛化 4xx）", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "fl-400" })
  assert.equal(first.body.model, "alpha-free")

  await respond(live.hooks, { sessionID: "fl-400", status: 400, body: FREE_LIMIT_400, retryAfter: 120 })
  const cooled = readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).get("alpha-free")
  assert.ok(cooled, "the quota-exhausted model must be cooled although the gateway answered 400")
  assert.equal(cooled.reason, "FreeUsageLimit")
  const secondsLeft = (cooled.until - Date.now()) / 1000
  assert.ok(secondsLeft > 60 && secondsLeft <= 120, `Retry-After must be honoured (got ${secondsLeft.toFixed(0)}s)`)

  // 同一会话的下一次请求轮换到下一个模型。
  const second = await request(live.hooks, { sessionID: "fl-400" })
  assert.equal(second.body.model, "beta-free", "the request rotates past the quota-exhausted model")
  await respond(live.hooks, { sessionID: "fl-400" })
  await live.dispose?.()
})

test("响应 400 Free usage limit 无 Retry-After：冷却到 min(下一个 UTC 零点, freeLimitCooldownMs)，并记入垫底", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()
  const started = Date.now()
  await request(live.hooks, { sessionID: "fl-midnight" })
  await respond(live.hooks, { sessionID: "fl-midnight", status: 400, body: FREE_LIMIT_400 })

  const cooled = readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).get("alpha-free")
  assert.ok(cooled, "cooled even without Retry-After")
  const now = new Date()
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
  // v0.5.10 起以配置值为上限（默认 1h）：不再无条件冷却到下一个 UTC 零点
  // （那会让一次额度报错把模型停最长近 24h，盖掉用户的 freeLimitCooldownMs）。
  const capped = Math.min(midnight, started + 60 * 60_000)
  assert.ok(
    Math.abs(cooled.until - capped) < 2_000,
    `cools until min(next UTC midnight, freeLimitCooldownMs); got ${new Date(cooled.until).toISOString()}, expected ${new Date(capped).toISOString()}`,
  )
  // 垫底记忆落盘：健康环会把它排到最后。
  const rr = JSON.parse(fs.readFileSync(path.join(env.stateDir, "free-rotate.round-robin.json"), "utf8"))
  assert.ok(rr.failAt?.["alpha-free"] > 0, "the failure is persisted as health memory")
  await live.dispose?.()
})

test("重试 400 Free usage limit：允许重试（响应先到、归因记录已消费）", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()
  await request(live.hooks, { sessionID: "fl-retry" })
  await respond(live.hooks, { sessionID: "fl-retry", status: 400, body: FREE_LIMIT_400, retryAfter: 120 })

  const event = {
    sessionID: "fl-retry",
    kind: "primary",
    attempt: 2,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { status: 400, type: "provider.invalid-request", message: FREE_LIMIT_400 },
  }
  await live.hooks.retry(event)
  assert.deepEqual(event.decision, { retry: true, delay: 300 }, "a 400 free-limit must be retried so the request can rotate")
  await live.dispose?.()
})

// ---- S7 / S10：状态码与错误文本在两个钩子里的统一处理 ----
test("响应钩子读所有非 2xx 的响应体：403/500 上的额度耗尽文本也按 FreeUsageLimit 冷却", async (t) => {
  for (const status of [403, 500]) {
    const env = isolate(t, {
      config: { explore: 0, shortCooldownMs: 1_000, prefer: ["alpha-free"] },
      models: [model("alpha-free")],
    })
    const live = await env.start()
    const sessionID = `quota-${status}`
    await request(live.hooks, { sessionID })
    await respond(live.hooks, { sessionID, status, body: FREE_LIMIT_400 })
    const rec = readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).get("alpha-free")
    assert.ok(rec, `${status} with quota text must cool the model`)
    assert.equal(rec.reason, "FreeUsageLimit", `${status} with quota text must not be treated as a plain client/server error`)
    assert.ok(rec.until > Date.now() + 60_000, "quota cooldown uses freeLimitCooldownMs (capped by the next UTC midnight)")
    await live.dispose?.()
  }
})

test("408 在响应钩子也只给短 request-timeout 冷却", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, shortCooldownMs: 1_500, prefer: ["alpha-free"] },
    models: [model("alpha-free")],
  })
  const live = await env.start()
  await request(live.hooks, { sessionID: "timeout-resp" })
  await respond(live.hooks, { sessionID: "timeout-resp", status: 408, body: "timeout" })
  const rec = readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).get("alpha-free")
  assert.equal(rec?.reason, "request-timeout")
  assert.ok(rec.until > Date.now() && rec.until <= Date.now() + 1_600)
  await live.dispose?.()
})

test("普通 429 与 5xx：响应和 retry 两个钩子的理由与冷却时长一致", async (t) => {
  const cooldownFile = (env) => path.join(env.stateDir, "free-rotate.cooldowns.json")
  const config = { explore: 0, shortCooldownMs: 1_000, freeLimitCooldownMs: 60_000, prefer: ["alpha-free"] }

  const responseEnv = isolate(t, { config, models: [model("alpha-free")] })
  const responseLive = await responseEnv.start()
  await request(responseLive.hooks, { sessionID: "429-resp" })
  await respond(responseLive.hooks, { sessionID: "429-resp", status: 429, body: "slow down" })
  const r429 = readCooldowns(cooldownFile(responseEnv)).get("alpha-free")
  assert.equal(r429?.reason, "rate-limit", "plain 429 in the response hook uses the unified reason")
  assert.ok(r429.until > Date.now() + 59_000, "plain 429 uses freeLimitCooldownMs, not shortCooldownMs")
  await responseLive.dispose?.()

  const retryEnv = isolate(t, { config, models: [model("alpha-free")] })
  const retryLive = await retryEnv.start()
  await request(retryLive.hooks, { sessionID: "429-retry" })
  await retryLive.hooks.retry({
    sessionID: "429-retry",
    kind: "primary",
    attempt: 1,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { status: 429, type: "rate-limit" },
  })
  const r429Retry = readCooldowns(cooldownFile(retryEnv)).get("alpha-free")
  assert.equal(r429Retry?.reason, "rate-limit")
  assert.ok(r429Retry.until > Date.now() + 59_000)
  await retryLive.dispose?.()

  const serverEnv = isolate(t, { config, models: [model("alpha-free")] })
  const serverLive = await serverEnv.start()
  await request(serverLive.hooks, { sessionID: "5xx-resp" })
  await respond(serverLive.hooks, { sessionID: "5xx-resp", status: 503, body: "overloaded" })
  assert.equal(readCooldowns(cooldownFile(serverEnv)).get("alpha-free")?.reason, "http-503")
  await serverLive.dispose?.()

  const retryServerEnv = isolate(t, { config, models: [model("alpha-free")] })
  const retryServerLive = await retryServerEnv.start()
  await request(retryServerLive.hooks, { sessionID: "5xx-retry" })
  await retryServerLive.hooks.retry({
    sessionID: "5xx-retry",
    kind: "primary",
    attempt: 1,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { status: 503, type: "internal" },
  })
  const r5xx = readCooldowns(cooldownFile(retryServerEnv)).get("alpha-free")
  assert.equal(r5xx?.reason, "http-503", "5xx in the retry hook must not use a retry-<type> reason")
  assert.ok(r5xx.until <= Date.now() + 1_100, "5xx keeps the short cooldown")
  await retryServerLive.dispose?.()
})

// ---- S9 / S12：归因记录不能被歧义或成功窗口吞掉 ----
test("ambiguous retry 保留在途记录，后续带请求 id 的失败仍能归因", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "vision-free"] },
    models: [model("alpha-free"), model("vision-free", { capabilities: { input: ["text", "image"] } })],
  })
  const live = await env.start()
  const a = await request(live.hooks, { sessionID: "amb", requestID: "r1" })
  const b = await request(live.hooks, { sessionID: "amb", requestID: "r2", body: imageBody() })
  assert.deepEqual([a.body.model, b.body.model], ["alpha-free", "vision-free"])

  await live.hooks.retry({
    sessionID: "amb",
    kind: "primary",
    attempt: 1,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { status: 429, type: "rate-limit" },
  })
  const file = path.join(env.stateDir, "free-rotate.cooldowns.json")
  assert.equal(readCooldowns(file).size, 0, "ambiguous retry cools nothing")
  await respond(live.hooks, { sessionID: "amb", requestID: "r2", status: 429, body: "rate limited" })
  assert.equal(readCooldowns(file).has("vision-free"), true, "the in-flight record survived the ambiguous retry")
  await live.dispose?.()
})

test("歧义失败响应：不冷却，但清掉粘性，下一次请求轮换到下一个模型", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, strategy: "round-robin", prefer: ["a-free", "b-free", "c-free"] },
    models: [model("a-free"), model("b-free"), model("c-free")],
  })
  const live = await env.start()
  const r1 = await request(live.hooks, { sessionID: "amb-rot", requestID: "r1" })
  const r2 = await request(live.hooks, { sessionID: "amb-rot", requestID: "r2" })
  assert.deepEqual([r1.body.model, r2.body.model], ["a-free", "a-free"], "parallel requests reuse the sticky model")
  // 两个在途记录 + 无 id 的 429 响应 → 歧义：不能冷却任何模型。
  await respond(live.hooks, { sessionID: "amb-rot", status: 429, body: "rate limited" })
  const file = path.join(env.stateDir, "free-rotate.cooldowns.json")
  assert.equal(readCooldowns(file).size, 0, "ambiguous response cools nothing")
  const r3 = await request(live.hooks, { sessionID: "amb-rot" })
  assert.equal(r3.body.model, "b-free", "the retry continues past the failed model instead of sticking to a-free")
  await live.dispose?.()
})

test("歧义 retry：不冷却，但清掉粘性，下一次请求从失败模型的下一个继续", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, strategy: "round-robin", prefer: ["a-free", "b-free", "c-free"] },
    models: [model("a-free"), model("b-free"), model("c-free")],
  })
  const live = await env.start()
  await request(live.hooks, { sessionID: "amb-retry", requestID: "r1" })
  await request(live.hooks, { sessionID: "amb-retry", requestID: "r2" })
  await live.hooks.retry({
    sessionID: "amb-retry",
    kind: "primary",
    attempt: 1,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { status: 429, type: "rate-limit" },
  })
  const r3 = await request(live.hooks, { sessionID: "amb-retry" })
  assert.equal(r3.body.model, "b-free", "an ambiguous retry rotates away from the sticky model")
  await live.dispose?.()
})

test("歧义但成功的响应保留粘性（不过度轮换）", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["a-free", "b-free", "c-free"] },
    models: [model("a-free"), model("b-free"), model("c-free")],
  })
  const live = await env.start()
  await request(live.hooks, { sessionID: "amb-ok", requestID: "r1" })
  await request(live.hooks, { sessionID: "amb-ok", requestID: "r2" })
  await respond(live.hooks, { sessionID: "amb-ok", status: 200 })
  const r3 = await request(live.hooks, { sessionID: "amb-ok" })
  assert.equal(r3.body.model, "a-free", "a successful ambiguous response keeps the sticky model")
  await live.dispose?.()
})

test("重试时优先最近成功的模型，而不是按环上的位置续接", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, strategy: "round-robin", prefer: ["a-free", "b-free", "c-free"] },
    models: [model("a-free"), model("b-free"), model("c-free")],
  })
  const live = await env.start()
  await request(live.hooks, { sessionID: "rot-health", requestID: "r1" })
  await request(live.hooks, { sessionID: "rot-health", requestID: "r2" })
  // 另一个会话成功一次，把 b-free 变成“最近成功”的健康模型。
  const other = await request(live.hooks, { sessionID: "other", requestID: "o1" })
  assert.equal(other.body.model, "b-free", "second session takes the next round-robin turn")
  await respond(live.hooks, { sessionID: "other", requestID: "o1", status: 200 })
  // 本会话的失败是歧义的：不冷却 a-free，只清粘性。
  await respond(live.hooks, { sessionID: "rot-health", status: 429, body: "rate limited" })
  const r4 = await request(live.hooks, { sessionID: "rot-health" })
  assert.equal(r4.body.model, "b-free", "the retry prefers the recently successful model (positional continuation would pick c-free)")
  await live.dispose?.()
})

test("超时/传输错误给短冷却，避免刚失败的模型立刻被再选中", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, strategy: "round-robin", prefer: ["a-free", "b-free"] },
    models: [model("a-free"), model("b-free")],
  })
  const live = await env.start()
  await request(live.hooks, { sessionID: "to", requestID: "r1" })
  await live.hooks.retry({
    sessionID: "to",
    kind: "primary",
    attempt: 1,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { type: "timeout" },
  })
  const file = path.join(env.stateDir, "free-rotate.cooldowns.json")
  const cooled = readCooldowns(file)
  assert.equal(cooled.has("a-free"), true, "a timed-out model gets a short cooldown")
  await live.dispose?.()
})

test("带请求 id 的响应不能命中已成功的记录（includeOk=false）", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "vision-free"] },
    models: [model("alpha-free"), model("vision-free", { capabilities: { input: ["text", "image"] } })],
  })
  const live = await env.start()
  const a = await request(live.hooks, { sessionID: "id-ok", requestID: "r1" })
  const b = await request(live.hooks, { sessionID: "id-ok", requestID: "r2", body: imageBody() })
  assert.deepEqual([a.body.model, b.body.model], ["alpha-free", "vision-free"])
  await respond(live.hooks, { sessionID: "id-ok", requestID: "r1", status: 200 })

  const file = path.join(env.stateDir, "free-rotate.cooldowns.json")
  // 这条失败挂着已成功请求的 id：不能把后来的失败算到 alpha 上。
  await respond(live.hooks, { sessionID: "id-ok", requestID: "r1", status: 429, body: "rate limited" })
  assert.equal(readCooldowns(file).has("alpha-free"), false)

  // 换成在途请求的 id 仍然可以正常归因。
  await respond(live.hooks, { sessionID: "id-ok", requestID: "r2", status: 429, body: "rate limited" })
  assert.equal(readCooldowns(file).has("vision-free"), true)
  await live.dispose?.()
})

// ---- S14：任何来源的 until 都不超过 24 小时 ----
test("冷却上限 24 小时：两个钩子里极大的 Retry-After 都被截断", async (t) => {
  const config = { explore: 0, prefer: ["alpha-free"] }
  const responseEnv = isolate(t, { config, models: [model("alpha-free")] })
  const responseLive = await responseEnv.start()
  await request(responseLive.hooks, { sessionID: "clamp-resp" })
  await respond(responseLive.hooks, { sessionID: "clamp-resp", status: 429, body: "rate limited", retryAfter: 40 * 24 * 3600 })
  const rec = readCooldowns(path.join(responseEnv.stateDir, "free-rotate.cooldowns.json")).get("alpha-free")
  assert.ok(rec.until <= Date.now() + 24 * 3600_000 + 2_000, `response cooldown must be clamped, got ${rec.until - Date.now()}ms`)
  await responseLive.dispose?.()

  const retryEnv = isolate(t, { config, models: [model("alpha-free")] })
  const retryLive = await retryEnv.start()
  await request(retryLive.hooks, { sessionID: "clamp-retry" })
  await retryLive.hooks.retry({
    sessionID: "clamp-retry",
    kind: "primary",
    attempt: 1,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { status: 429, type: "rate-limit", retryAfter: 40 * 24 * 3600 },
  })
  const rec2 = readCooldowns(path.join(retryEnv.stateDir, "free-rotate.cooldowns.json")).get("alpha-free")
  assert.ok(rec2.until <= Date.now() + 24 * 3600_000 + 2_000, `retry cooldown must be clamped, got ${rec2.until - Date.now()}ms`)
  await retryLive.dispose?.()
})
