#!/usr/bin/env node
// 变体映射与 unsupported-parameter 自愈回归：
// - "default" 不在目标变体列表时不得从 ids[0] 注入 reasoningEffort；
// - 请求体已有的 effort 仍就近映射到支持的强度；
// - 400 "Unsupported parameter(s)" 记录待剥离参数、允许有界重试、不冷却模型；
// - 重试请求体里确实移除了被拒绝的参数。
// 全部使用临时 HOME/XDG 与 mock ctx.model.list()，不联网、不调用真实模型。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import plugin, { parseUnsupportedParams, readCooldowns } from "../src/index.js"

// 文件级兜底：整个测试进程的 XDG 状态都指向临时目录，任何未隔离的写入都绝不触碰真实状态。
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-variant-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-variant-fileguard", "home")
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

function isolate(t, { config = { explore: 0 }, models = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-variant-"))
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
  return { root, project, stateDir, ctx, hooks, start }
}

async function request(hooks, { sessionID = "s1", kind = "primary", body, variant } = {}) {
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
  if (variant) event.model = { providerID: "opencode", id: "free-rotate", variant }
  await hooks["http.request"](event)
  return { event, body: JSON.parse(await event.request.text()) }
}

const respond = (hooks, { sessionID = "s1", kind = "primary", status = 200, body = "ok" } = {}) =>
  hooks["http.response"]({
    sessionID,
    kind,
    response: new Response(body, { status }),
  })

async function retry(hooks, { sessionID = "s1", kind = "primary", attempt = 1, status = 400, message = "" } = {}) {
  const event = {
    sessionID,
    kind,
    attempt,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { status, type: "invalid-request", message },
  }
  await hooks.retry(event)
  return event
}

test("解析 unsupported parameter：大小写、反引号/引号与逗号分隔", () => {
  assert.deepEqual(parseUnsupportedParams("Validation: Unsupported parameter(s): `reasoningEffort`"), ["reasoningEffort"])
  assert.deepEqual(parseUnsupportedParams("UNSUPPORTED PARAMETERS: \"reasoning_effort\", 'temperature'"), ["reasoning_effort", "temperature"])
  assert.deepEqual(parseUnsupportedParams("Unsupported parameter(s): reasoningEffort, top_p"), ["reasoningEffort", "top_p"])
  assert.deepEqual(parseUnsupportedParams('Unsupported parameter(s): "reasoningEffort, temperature"'), ["reasoningEffort", "temperature"])
  assert.deepEqual(parseUnsupportedParams({ error: { message: "Unsupported parameter(s): `reasoningEffort` and `temperature`" } }), ["reasoningEffort", "temperature"])
  assert.deepEqual(parseUnsupportedParams('{"error":{"message":"Unsupported parameter(s): \\"reasoningEffort\\""}}'), ["reasoningEffort"])
  assert.deepEqual(parseUnsupportedParams("Bad Request"), [])
  assert.deepEqual(parseUnsupportedParams(null), [])
})

test("变体映射：default -> none 不再注入 reasoningEffort", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["nemotron"] },
    models: [model("nemotron", { variants: [{ id: "none", settings: { reasoningEffort: "none" } }] })],
  })
  const live = await env.start()
  const result = await request(live.hooks, { sessionID: "default", variant: "default" })
  assert.equal(result.body.model, "nemotron")
  assert.equal(Object.hasOwn(result.body, "reasoningEffort"), false, "must not inject reasoningEffort")
  assert.equal(Object.hasOwn(result.body, "reasoning_effort"), false, "must not inject reasoning_effort")
  await respond(live.hooks, { sessionID: "default" })
  await live.dispose?.()
})

test("变体映射：default 变体不重映射已有 effort，也不拷贝 settings", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["nemotron"] },
    models: [
      model("nemotron", {
        variants: [{ id: "low", settings: { reasoningEffort: "low", reasoningSummary: "auto", temperature: 0.2 } }],
      }),
    ],
  })
  const live = await env.start()
  const result = await request(live.hooks, {
    sessionID: "default-effort",
    variant: "default",
    body: { model: "free-rotate", messages: [{ role: "user", content: "hi" }], reasoningEffort: "medium" },
  })
  assert.equal(result.body.model, "nemotron")
  assert.equal(result.body.reasoningEffort, "medium", "default variant must leave existing effort untouched (Zen gateway rejects remapped effort with FreeUsageLimit)")
  assert.equal(Object.hasOwn(result.body, "temperature"), false, "default variant must not copy any variant settings")
  assert.equal(Object.hasOwn(result.body, "reasoningSummary"), false, "default variant must not inject reasoningSummary")
  await respond(live.hooks, { sessionID: "default-effort" })
  await live.dispose?.()
})

test("变体映射：已有的 camelCase effort 仍映射到最近支持级别", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["nemotron"] },
    models: [
      model("nemotron", {
        variants: [
          { id: "low", settings: { reasoningEffort: "low" } },
          { id: "max", settings: { reasoningEffort: "max" } },
        ],
      }),
    ],
  })
  const live = await env.start()
  const result = await request(live.hooks, {
    sessionID: "camel",
    variant: "high",
    body: { model: "free-rotate", messages: [{ role: "user", content: "hi" }], reasoningEffort: "high" },
  })
  assert.equal(result.body.model, "nemotron")
  assert.equal(result.body.reasoningEffort, "max", "existing effort must be remapped to the nearest supported level")
  assert.equal(Object.hasOwn(result.body, "reasoning_effort"), false, "must not add the other effort spelling")
  await respond(live.hooks, { sessionID: "camel" })
  await live.dispose?.()
})

test("变体映射：已有的 snake_case effort 仍映射到最近支持级别", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["nemotron"] },
    models: [
      model("nemotron", {
        variants: [
          { id: "low", settings: { reasoning_effort: "low" } },
          { id: "max", settings: { reasoning_effort: "max" } },
        ],
      }),
    ],
  })
  const live = await env.start()
  const result = await request(live.hooks, {
    sessionID: "snake",
    variant: "high",
    body: { model: "free-rotate", messages: [{ role: "user", content: "hi" }], reasoning_effort: "high" },
  })
  assert.equal(result.body.model, "nemotron")
  assert.equal(result.body.reasoning_effort, "max", "existing snake_case effort must be remapped")
  assert.equal(Object.hasOwn(result.body, "reasoningEffort"), false, "must not add the other effort spelling")
  await respond(live.hooks, { sessionID: "snake" })
  await live.dispose?.()
})

test("400 unsupported parameter：剥离参数、有界重试、重试成功且不冷却模型", async (t) => {
  const message = "Validation: Unsupported parameter(s): `reasoningEffort`"
  const env = isolate(t, {
    config: { explore: 0, prefer: ["nemotron"], retryDelayMs: 7 },
    models: [model("nemotron", { variants: [{ id: "high", settings: { reasoningEffort: "high" } }] })],
  })
  const live = await env.start()
  const body = {
    model: "free-rotate",
    messages: [{ role: "user", content: "hello" }],
    reasoningEffort: "high",
    temperature: 0.2,
  }

  const first = await request(live.hooks, { sessionID: "heal", variant: "high", body })
  assert.equal(first.body.model, "nemotron")
  assert.equal(first.body.reasoningEffort, "high")

  await respond(live.hooks, { sessionID: "heal", status: 400, body: JSON.stringify({ error: { message } }) })
  assert.equal(readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).size, 0, "unsupported parameter must not cool the model")

  const retryEvent = await retry(live.hooks, { sessionID: "heal", message })
  assert.deepEqual(retryEvent.decision, { retry: true, delay: 7 }, "unsupported parameter should get one bounded retry")
  assert.equal(readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).size, 0, "retry must not cool the model")

  const retried = await request(live.hooks, { sessionID: "heal", variant: "high", body })
  assert.equal(retried.body.model, "nemotron")
  assert.equal(Object.hasOwn(retried.body, "reasoningEffort"), false, "rejected parameter must be removed from the retried body")
  assert.equal(retried.body.temperature, 0.2, "unrelated request fields must be preserved")
  await respond(live.hooks, { sessionID: "heal", status: 200 })

  const after = await request(live.hooks, { sessionID: "heal", variant: "high", body })
  assert.equal(after.body.model, "nemotron", "model must stay eligible after self-heal")
  assert.equal(Object.hasOwn(after.body, "reasoningEffort"), false, "the session keeps stripping the rejected parameter")
  await respond(live.hooks, { sessionID: "heal", status: 200 })
  await live.dispose?.()
})

test("变体映射：任何变体都不拷贝非 effort 的 settings", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["nemotron"] },
    models: [
      model("nemotron", {
        variants: [{ id: "low", settings: { reasoningEffort: "low", thinking: { type: "disabled" }, reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } }],
      }),
    ],
  })
  const live = await env.start()
  const body = { model: "free-rotate", messages: [{ role: "user", content: "hello" }], reasoningEffort: "max" }

  // max 不在目标档位里 → 就高找不到 → 退到 low，只改 effort。
  const result = await request(live.hooks, { sessionID: "no-copy", variant: "max", body })
  assert.equal(result.body.model, "nemotron")
  assert.equal(result.body.reasoningEffort, "low", "existing effort is remapped to the target variant's value")
  for (const key of ["thinking", "reasoningSummary", "include"]) {
    assert.equal(Object.hasOwn(result.body, key), false, `${key} is a provider option, not a wire field; it must never be copied`)
  }
  await respond(live.hooks, { sessionID: "no-copy" })
  await live.dispose?.()
})

// 当前免费池的真实档位形状。
const POOL = {
  deepseek: ["low", "high", "max"],
  muse: ["minimal", "low", "medium", "high", "xhigh", "max"],
  subq: ["low", "high", "max"],
  hy4: ["none", "high"],
  nemotron: ["none", "minimal", "low", "medium", "high", "xhigh"],
}
const withVariants = (ids) => ids.map((id) => ({ id, settings: { reasoningEffort: id } }))

test("三档映射表：none 取最轻档，medium / max 就高", async (t) => {
  // [目标, 选中档位, 期望实际发送的 effort, 是否应产生映射日志]
  const cases = [
    ["deepseek", "none", "low", true],
    ["muse", "none", "minimal", true],
    ["subq", "none", "low", true],
    ["hy4", "none", "none", false],
    ["nemotron", "none", "none", false],
    ["deepseek", "medium", "high", true],
    ["muse", "medium", "medium", false],
    ["subq", "medium", "high", true],
    ["hy4", "medium", "high", true],
    ["nemotron", "medium", "medium", false],
    ["deepseek", "max", "max", false],
    ["muse", "max", "max", false],
    ["subq", "max", "max", false],
    ["hy4", "max", "high", true],
    ["nemotron", "max", "xhigh", true],
  ]
  let index = 0
  for (const [target, requested, expected, remapped] of cases) {
    const env = isolate(t, {
      config: { explore: 0, prefer: [target] },
      models: [model(target, { variants: withVariants(POOL[target]) })],
    })
    const live = await env.start()
    const sessionID = `tier-${index++}`
    const logFile = path.join(env.stateDir, "free-rotate.log")
    const before = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : ""
    const result = await request(live.hooks, {
      sessionID,
      variant: requested,
      body: { model: "free-rotate", messages: [{ role: "user", content: "hi" }], reasoningEffort: requested },
    })
    assert.equal(result.body.model, target)
    assert.equal(result.body.reasoningEffort, expected, `${target} ← ${requested}`)
    assert.equal(Object.hasOwn(result.body, "reasoning_effort"), false, "must not add the other effort spelling")
    const after = fs.readFileSync(logFile, "utf8")
    const hasRemapLog = after.slice(before.length).includes("VARIANT remap")
    assert.equal(hasRemapLog, remapped, `${target} ← ${requested}: remap log presence`)
    await respond(live.hooks, { sessionID })
    await live.dispose?.()
  }
})

test("变体映射：Responses 形状改写 reasoning.effort，且不新增字段", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["nemotron"] },
    models: [model("nemotron", { variants: withVariants(POOL.nemotron) })],
  })
  const live = await env.start()
  const responsesBody = {
    model: "free-rotate",
    input: [{ role: "user", content: "hi" }],
    reasoning: { effort: "max" },
    stream: true,
  }
  const result = await request(live.hooks, { sessionID: "responses", variant: "max", body: responsesBody })
  assert.equal(result.body.model, "nemotron")
  assert.deepEqual(result.body.reasoning, { effort: "xhigh" }, "Responses effort slot is remapped to the model's top tier")
  assert.equal(Object.hasOwn(result.body, "reasoningEffort"), false, "must not add a Chat Completions effort field")
  assert.equal(Object.hasOwn(result.body, "stream_options"), false, "Responses body must stay free of Chat-only fields")
  await respond(live.hooks, { sessionID: "responses" })
  await live.dispose?.()
})

test("变体映射：请求体没有 effort 槽位时不注入", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["deepseek"] },
    models: [model("deepseek", { variants: withVariants(POOL.deepseek) })],
  })
  const live = await env.start()
  const result = await request(live.hooks, { sessionID: "no-slot", variant: "none", body: { model: "free-rotate", messages: [{ role: "user", content: "hi" }] } })
  assert.equal(result.body.model, "deepseek")
  assert.equal(Object.hasOwn(result.body, "reasoningEffort"), false, "no effort in the request means nothing to remap")
  assert.equal(Object.hasOwn(result.body, "reasoning_effort"), false)
  assert.equal(Object.hasOwn(result.body, "reasoning"), false)
  await respond(live.hooks, { sessionID: "no-slot" })
  await live.dispose?.()
})

// ---- S11：unsupported-parameter 重试上限固定为 attempt <= 3 ----
test("unsupported parameter 有界重试最多三次，与目录大小无关", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["nemotron"] },
    models: [model("nemotron")], // 目录只有一个模型：旧的按 catalog.length 计数会在 attempt=2 就拒绝
  })
  const live = await env.start()
  const message = "Validation: Unsupported parameter(s): `reasoningEffort`"
  for (const [sessionID, attempt, expected] of [["bound-2", 2, true], ["bound-4", 4, false]]) {
    await request(live.hooks, {
      sessionID,
      body: { model: "free-rotate", messages: [{ role: "user", content: "hello" }], reasoningEffort: "high" },
    })
    await respond(live.hooks, { sessionID, status: 400, body: JSON.stringify({ error: { message } }) })
    const event = await retry(live.hooks, { sessionID, attempt, message })
    if (expected) assert.deepEqual(event.decision, { retry: true, delay: 300 }, `attempt ${attempt} is within the bound`)
    else assert.notEqual(event.decision?.retry, true, `attempt ${attempt} exceeds the bound`)
  }
  await live.dispose?.()
})

// ---- S13：拒绝参数按模型隔离，remap 不得重新注入 ----
test("模型 A 拒绝 reasoningEffort 后，路由到 B 的请求仍携带该参数", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "beta-free"] },
    models: [
      model("alpha-free", { variants: [{ id: "high", settings: { reasoningEffort: "high" } }] }),
      model("beta-free", { variants: [{ id: "low", settings: { reasoningEffort: "low" } }] }),
    ],
  })
  const live = await env.start()
  const body = { model: "free-rotate", messages: [{ role: "user", content: "hello" }], reasoningEffort: "high" }
  const first = await request(live.hooks, { sessionID: "scoped", variant: "high", body })
  assert.equal(first.body.model, "alpha-free")
  await respond(live.hooks, {
    sessionID: "scoped",
    status: 400,
    body: JSON.stringify({ error: { message: "Validation: Unsupported parameter(s): `reasoningEffort`" } }),
  })

  // 让 A 冷却（另一个 session 的失败即可），同一 session 下次必然路由到 B。
  // 轮询计数归零，确保 cooler 会话恰好选到 A。
  fs.writeFileSync(path.join(env.stateDir, "free-rotate.round-robin.json"), JSON.stringify({ version: 1, n: 0, okAt: {}, failAt: {} }))
  const cooler = await request(live.hooks, { sessionID: "cooler" })
  assert.equal(cooler.body.model, "alpha-free")
  await respond(live.hooks, { sessionID: "cooler", status: 429, body: "rate limited" })
  const second = await request(live.hooks, { sessionID: "scoped", variant: "high", body })
  assert.equal(second.body.model, "beta-free")
  assert.equal(second.body.reasoningEffort, "low", "B never rejected the parameter; it may still be remapped, but must not be stripped")
  await live.dispose?.()
})

test("变体重映射不会重新加入该模型已拒绝的 effort 参数", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["nemotron"] },
    models: [model("nemotron", { variants: [{ id: "low", settings: { reasoningEffort: "low" } }] })],
  })
  const live = await env.start()
  const message = "Validation: Unsupported parameter(s): `reasoningEffort`"
  const body = { model: "free-rotate", messages: [{ role: "user", content: "hello" }], reasoningEffort: "high" }
  const first = await request(live.hooks, { sessionID: "remap", variant: "high", body })
  assert.equal(first.body.reasoningEffort, "low", "variant high is remapped to the only supported tier")
  await respond(live.hooks, { sessionID: "remap", status: 400, body: JSON.stringify({ error: { message } }) })
  await retry(live.hooks, { sessionID: "remap", message })

  const again = await request(live.hooks, { sessionID: "remap", variant: "high", body })
  assert.equal(Object.hasOwn(again.body, "reasoningEffort"), false, "remap must not re-add a rejected parameter")
  await live.dispose?.()
})
