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
  fs.writeFileSync(path.join(project, ".opencode", "free-rotate.json"), JSON.stringify(config))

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

test("400 unsupported parameter：来自变体 settings 的非 effort 参数剥离后不再被映射写回", async (t) => {
  const message = "Validation: Unsupported parameter(s): `thinking`"
  const env = isolate(t, {
    config: { explore: 0, prefer: ["nemotron"], retryDelayMs: 7 },
    models: [model("nemotron", { variants: [{ id: "none", settings: { thinking: { type: "disabled" } } }] })],
  })
  const live = await env.start()
  const body = { model: "free-rotate", messages: [{ role: "user", content: "hello" }] }

  const first = await request(live.hooks, { sessionID: "variant-param", variant: "high", body })
  assert.equal(first.body.model, "nemotron")
  assert.deepEqual(first.body.thinking, { type: "disabled" }, "variant settings are applied on the first request")

  await respond(live.hooks, { sessionID: "variant-param", status: 400, body: JSON.stringify({ error: { message } }) })
  await retry(live.hooks, { sessionID: "variant-param", message })

  const retried = await request(live.hooks, { sessionID: "variant-param", variant: "high", body })
  assert.equal(retried.body.model, "nemotron")
  assert.equal(Object.hasOwn(retried.body, "thinking"), false, "a rejected parameter must not be re-added by the variant remap")

  await respond(live.hooks, { sessionID: "variant-param", status: 200 })
  const later = await request(live.hooks, { sessionID: "variant-param", variant: "high", body })
  assert.equal(Object.hasOwn(later.body, "thinking"), false, "the session keeps the rejected parameter stripped")
  await respond(live.hooks, { sessionID: "variant-param", status: 200 })
  await live.dispose?.()
})
