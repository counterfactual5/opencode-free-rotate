#!/usr/bin/env node
// 轮询策略回归：
// - 默认策略是 round-robin：每个新会话领环上的下一个模型，prefer 不参与；
// - 会话内保持粘性，且不消耗轮询计数；
// - 模型失败被冷却后，重试从它在环上的下一个继续，而不是回到开头；
// - 冷却中的模型被跳过；
// - 计数器跨插件实例共享并在重启后续接；
// - 计数文件损坏或锁争用时降级，不抛错也不阻塞请求；
// - strategy: "prefer" 保留旧行为，未知取值回退默认。
// 全部使用临时 HOME/XDG 与 mock ctx.model.list()，不联网、不调用真实模型。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "os"
import path from "node:path"
import plugin, { nextRoundRobin } from "../src/index.js"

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
const POOL = [
  model("a-free"),
  model("b-free"),
  model("c-free"),
]
const RR_FILE = "free-rotate.round-robin.json"

function isolate(t, { config = { explore: 0 }, models = POOL } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-rr-"))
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
  // 每次.start()都是一个独立的插件实例（独立内存状态），共享同一个 state 目录。
  const start = async () => {
    const dispose = await plugin.setup(ctx)
    return { hooks, dispose }
  }
  const stateDir = path.join(stateHome, "opencode", "free-rotate")
  return { root, project, configHome, stateDir, start }
}

async function request(hooks, { sessionID, body } = {}) {
  const payload = body ?? { model: "free-rotate", messages: [{ role: "user", content: "hello" }] }
  const event = {
    request: new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
    sessionID,
    kind: "primary",
  }
  await hooks["http.request"](event)
  return { event, body: JSON.parse(await event.request.text()) }
}

const respond = (hooks, { sessionID, status = 200, body = "ok", retryAfter } = {}) =>
  hooks["http.response"]({
    sessionID,
    kind: "primary",
    response: new Response(body, { status, headers: retryAfter ? { "retry-after": String(retryAfter) } : {} }),
  })

const turn = (env) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(env.stateDir, RR_FILE), "utf8")).n
  } catch {
    return null
  }
}

test("默认即轮询：新会话按 id 顺序轮流，prefer 不参与", async (t) => {
  const env = isolate(t, { config: { explore: 0, prefer: ["c-free", "a-free", "b-free"] } })
  const live = await env.start()
  const picks = []
  for (const id of ["s1", "s2", "s3", "s4"]) {
    const result = await request(live.hooks, { sessionID: id })
    picks.push(result.body.model)
    await respond(live.hooks, { sessionID: id })
  }
  assert.deepEqual(picks, ["a-free", "b-free", "c-free", "a-free"], "round-robin follows id order, not prefer")
  assert.equal(turn(env), 4, "each new session consumes exactly one turn")
  await live.dispose?.()
})

test("轮询下会话保持粘性，且不消耗轮询计数", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "sticky-session" })
  assert.equal(first.body.model, "a-free")
  const afterFirst = turn(env)

  const second = await request(live.hooks, { sessionID: "sticky-session" })
  assert.equal(second.body.model, "a-free", "the same session keeps its model")
  assert.equal(turn(env), afterFirst, "a sticky pick must not consume a turn")
  await respond(live.hooks, { sessionID: "sticky-session" })
  await live.dispose?.()
})

test("模型被冷却后，重试从环上的下一个继续，而不是回到开头", async (t) => {
  const forward = isolate(t)
  const live = await forward.start()
  // s1 领到 a；s2 领到 b。
  await request(live.hooks, { sessionID: "s1" })
  await respond(live.hooks, { sessionID: "s1" })
  const onB = await request(live.hooks, { sessionID: "s2" })
  assert.equal(onB.body.model, "b-free")

  // b 返回 429，被冷却。
  await respond(live.hooks, { sessionID: "s2", status: 429, body: JSON.stringify({ error: { message: "rate limited" } }) })
  const retry = await request(live.hooks, { sessionID: "s2" })
  assert.equal(retry.body.model, "c-free", "continue from the next model on the ring")
  await respond(live.hooks, { sessionID: "s2" })
  await live.dispose?.()

  // 环的末尾回绕：c 冷却后，重试回到 a。
  const wrap = isolate(t)
  const liveWrap = await wrap.start()
  for (const id of ["w1", "w2"]) {
    await request(liveWrap.hooks, { sessionID: id })
    await respond(liveWrap.hooks, { sessionID: id })
  }
  const onC = await request(liveWrap.hooks, { sessionID: "w3" })
  assert.equal(onC.body.model, "c-free")
  await respond(liveWrap.hooks, { sessionID: "w3", status: 429, body: "rate limited" })
  const wrapped = await request(liveWrap.hooks, { sessionID: "w3" })
  assert.equal(wrapped.body.model, "a-free", "the ring wraps around")
  await respond(liveWrap.hooks, { sessionID: "w3" })
  await liveWrap.dispose?.()
})

test("冷却中的模型被跳过，不计入轮询结果", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  // s1 领到 a，s2 领到 b；把 b 冷却。此后可选环只剩 [a, c]。
  await request(live.hooks, { sessionID: "s1" })
  await respond(live.hooks, { sessionID: "s1" })
  await request(live.hooks, { sessionID: "s2" })
  await respond(live.hooks, { sessionID: "s2", status: 429, body: "rate limited", retryAfter: 600 })

  const picks = []
  for (const id of ["s3", "s4", "s5"]) {
    const result = await request(live.hooks, { sessionID: id })
    picks.push(result.body.model)
    await respond(live.hooks, { sessionID: id })
  }
  assert.ok(!picks.includes("b-free"), `cooling model must be skipped, got ${picks}`)
  // 轮询号 2、3、4 对 2 个候选取模：0、1、0。
  assert.deepEqual(picks, ["a-free", "c-free", "a-free"])
  await live.dispose?.()
})

test("图片请求只在视觉模型组成的环上轮询", async (t) => {
  const env = isolate(t, {
    models: [model("a-free"), model("b-free", { capabilities: { input: ["text", "image"] } }), model("c-free", { capabilities: { input: ["text", "image"] } })],
  })
  const live = await env.start()
  const image = {
    model: "free-rotate",
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,x" } }] }],
  }
  const picks = []
  for (const id of ["i1", "i2", "i3"]) {
    const result = await request(live.hooks, { sessionID: id, body: image })
    picks.push(result.body.model)
    await respond(live.hooks, { sessionID: id })
  }
  assert.deepEqual(picks, ["b-free", "c-free", "b-free"])
  await live.dispose?.()
})

test("轮询计数跨插件实例共享，并在重启后续接", async (t) => {
  const env = isolate(t)
  const first = await env.start()
  const a = await request(first.hooks, { sessionID: "x1" })
  const b = await request(first.hooks, { sessionID: "x2" })
  assert.deepEqual([a.body.model, b.body.model], ["a-free", "b-free"])
  await respond(first.hooks, { sessionID: "x1" })
  await respond(first.hooks, { sessionID: "x2" })
  await first.dispose?.()

  // 新实例内存状态是空的：只有持久化计数才能让它接着轮，而不是重新从 a 开始。
  const second = await env.start()
  const c = await request(second.hooks, { sessionID: "x3" })
  assert.equal(c.body.model, "c-free", "a new plugin instance continues the shared counter")
  await respond(second.hooks, { sessionID: "x3" })
  await second.dispose?.()
})

test("计数文件权限 0600，位于 XDG state 目录", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  await request(live.hooks, { sessionID: "perm" })
  const file = path.join(env.stateDir, RR_FILE)
  assert.ok(fs.existsSync(file), "counter file is written on the first turn")
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  for (const dir of [env.project, env.configHome]) {
    const copy = path.join(dir, RR_FILE)
    assert.equal(fs.existsSync(copy), false, `${dir} must not hold the counter`)
  }
  await respond(live.hooks, { sessionID: "perm" })
  await live.dispose?.()
})

test("计数文件损坏时从 0 重新开始，不抛错", async (t) => {
  const env = isolate(t)
  fs.mkdirSync(env.stateDir, { recursive: true })
  fs.writeFileSync(path.join(env.stateDir, RR_FILE), "not json at all")
  const live = await env.start()
  const result = await request(live.hooks, { sessionID: "corrupt" })
  assert.equal(result.body.model, "a-free")
  assert.equal(turn(env), 1, "the corrupt file is replaced with a fresh counter")
  await respond(live.hooks, { sessionID: "corrupt" })
  await live.dispose?.()
})

test("拿不到共享计数（锁被占用）时降级为进程内计数，请求不受影响", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const lock = `${path.join(env.stateDir, RR_FILE)}.lock`
  fs.mkdirSync(env.stateDir, { recursive: true })
  fs.mkdirSync(lock) // 新鲜的锁：另一个进程正在读写
  t.after(() => {
    try {
      fs.rmdirSync(lock)
    } catch {}
  })
  const result = await request(live.hooks, { sessionID: "locked" })
  assert.ok(["a-free", "b-free", "c-free"].includes(result.body.model), "a model is still chosen")
  assert.equal(fs.existsSync(lock), true, "the foreign lock is left alone")
  fs.rmdirSync(lock)
  await respond(live.hooks, { sessionID: "locked" })
  await live.dispose?.()
})

test("nextRoundRobin：顺序递增，损坏归零，锁争用走兜底", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-rr-unit-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, RR_FILE)
  assert.equal(nextRoundRobin(file), 0)
  assert.equal(nextRoundRobin(file), 1)
  assert.equal(nextRoundRobin(file), 2)

  fs.writeFileSync(file, "{broken")
  assert.equal(nextRoundRobin(file), 0)

  fs.mkdirSync(`${file}.lock`)
  t.after(() => {
    try {
      fs.rmdirSync(`${file}.lock`)
    } catch {}
  })
  assert.equal(nextRoundRobin(file, { next: () => 42 }), 42, "falls back when the lock is held")
  fs.rmdirSync(`${file}.lock`)
})

test("strategy: prefer 保留旧行为；未知取值回退轮询", async (t) => {
  const preferred = isolate(t, { config: { explore: 0, strategy: "prefer", prefer: ["c-free", "a-free"] } })
  const livePreferred = await preferred.start()
  const picks = []
  for (const id of ["p1", "p2", "p3"]) {
    const result = await request(livePreferred.hooks, { sessionID: id })
    picks.push(result.body.model)
    await respond(livePreferred.hooks, { sessionID: id })
  }
  assert.deepEqual(picks, ["c-free", "c-free", "c-free"], "prefer keeps picking the preferred model")
  await livePreferred.dispose?.()

  const unknown = isolate(t, { config: { explore: 0, strategy: "roundrobin", prefer: ["c-free"] } })
  const liveUnknown = await unknown.start()
  const rotated = []
  for (const id of ["u1", "u2"]) {
    const result = await request(liveUnknown.hooks, { sessionID: id })
    rotated.push(result.body.model)
    await respond(liveUnknown.hooks, { sessionID: id })
  }
  assert.deepEqual(rotated, ["a-free", "b-free"], "an unknown strategy name falls back to round-robin")
  await liveUnknown.dispose?.()
})
