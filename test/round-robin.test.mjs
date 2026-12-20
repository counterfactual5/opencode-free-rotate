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
import plugin, { bumpRoundRobinTurn, FAIL_DEMOTE_MS, persistRoundRobinHealth, readCooldowns, readRoundRobinState } from "../src/index.js"

// 文件级兜底：整个测试进程的 XDG 状态都指向临时目录，任何未隔离的写入都绝不触碰真实状态。
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-rr-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-rr-fileguard", "home")
fs.mkdirSync(process.env.HOME, { recursive: true })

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

async function request(hooks, { sessionID, body, kind = "primary", requestID } = {}) {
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

const respond = (hooks, { sessionID, kind = "primary", status = 200, body = "ok", retryAfter, requestID } = {}) =>
  hooks["http.response"]({
    sessionID,
    kind,
    ...(requestID ? { requestID } : {}),
    response: new Response(body, { status, headers: retryAfter ? { "retry-after": String(retryAfter) } : {} }),
  })

const writeRR = (env, state) => {
  fs.mkdirSync(env.stateDir, { recursive: true })
  fs.writeFileSync(path.join(env.stateDir, RR_FILE), JSON.stringify({ version: 1, n: 0, okAt: {}, failAt: {}, ...state }))
}
const readRR = (env) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(env.stateDir, RR_FILE), "utf8"))
  } catch {
    return { n: null, okAt: {}, failAt: {} }
  }
}
// 独立的插件实例：同一 state 目录、独立内存状态，模拟另一个 OpenCode 进程。
const startPeer = async (env, models = POOL) => {
  const hooks = {}
  const ctx = {
    location: { directory: env.project },
    model: { list: async () => models },
    event: { subscribe: async function* () {} },
    session: { hook: async (name, fn) => { hooks[name] = fn } },
  }
  const dispose = await plugin.setup(ctx)
  return { hooks, dispose }
}

const turn = (env) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(env.stateDir, RR_FILE), "utf8")).n
  } catch {
    return null
  }
}

test("默认即轮询：健康环排序，最近成功的模型开启周期，prefer 不参与", async (t) => {
  const env = isolate(t, { config: { explore: 0, prefer: ["c-free", "a-free", "b-free"] } })
  const live = await env.start()
  const picks = []
  for (const id of ["s1", "s2", "s3", "s4"]) {
    const result = await request(live.hooks, { sessionID: id })
    picks.push(result.body.model)
    await respond(live.hooks, { sessionID: id })
  }
  // 每个成功都会把该模型提到环首，所以周期以最近成功的模型开环。
  assert.deepEqual(picks, ["a-free", "b-free", "c-free", "c-free"], "round-robin follows the health ring, not prefer")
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

  // b 耗尽额度并被冷却：FreeUsageLimit 仍会在健康环上垫底（普通 429 已不再垫底）。
  await respond(live.hooks, { sessionID: "s2", status: 429, body: JSON.stringify({ error: { message: "FreeUsageLimit" } }) })
  const retry = await request(live.hooks, { sessionID: "s2" })
  assert.equal(retry.body.model, "a-free", "continue from the failed model's next on the health ring")
  await respond(live.hooks, { sessionID: "s2" })
  await live.dispose?.()

  // 环的末尾回绕：c 冷却后，健康环上 c 的下一个可用是 b（最近成功优先）。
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
  // w1/w2 的成功时间戳可能落在同一毫秒，环内排序回退按 id：落点是 a 或 b 都对，
  // 关键是绝不回到刚失败的 c。
  assert.ok(
    ["a-free", "b-free"].includes(wrapped.body.model),
    `the retry wraps to a healthy model, not the failed one (got ${wrapped.body.model})`,
  )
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
    // 成功时间戳的毫秒可能并列；留出间隔让“最近成功”的排序可确定。
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.ok(!picks.includes("b-free"), `cooling model must be skipped, got ${picks}`)
  // 轮询号 2、3、4；b 失败垫底，c 在 s4 成功后升到环首。
  assert.deepEqual(picks, ["a-free", "c-free", "c-free"])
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
    // 成功时间戳的毫秒可能并列；留出间隔让“最近成功”的排序可确定。
    await new Promise((r) => setTimeout(r, 5))
  }
  // i2 的成功把 c 提到环首，i3 仍只在视觉模型里轮。
  assert.deepEqual(picks, ["b-free", "c-free", "c-free"])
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

  // 新实例内存状态是空的：健康记忆来自持久化文件，已知可用的模型开启新周期。
  const second = await env.start()
  const c = await request(second.hooks, { sessionID: "x3" })
  assert.equal(c.body.model, "c-free", "a new plugin instance continues the shared counter (turn 2)")
  await respond(second.hooks, { sessionID: "x3" })
  await second.dispose?.()
})

test("已知可用优先：成功过的模型开启新周期", async (t) => {
  const env = isolate(t)
  fs.mkdirSync(env.stateDir, { recursive: true })
  fs.writeFileSync(
    path.join(env.stateDir, RR_FILE),
    JSON.stringify({ version: 1, n: 0, okAt: { "b-free": Date.now() }, failAt: {} }),
  )
  const live = await env.start()
  const result = await request(live.hooks, { sessionID: "known-good" })
  assert.equal(result.body.model, "b-free", "on a fresh counter the healthiest model opens the cycle")
  await respond(live.hooks, { sessionID: "known-good" })
  await live.dispose?.()
})

test("失败垫底：最近限额的模型只在其余都不可用时才被探测", async (t) => {
  const env = isolate(t)
  fs.mkdirSync(env.stateDir, { recursive: true })
  const now = Date.now()
  fs.writeFileSync(
    path.join(env.stateDir, RR_FILE),
    JSON.stringify({ version: 1, n: 0, okAt: {}, failAt: { "a-free": now - 60_000 } }),
  )
  const live = await env.start()
  const picks = []
  for (const id of ["f1", "f2"]) {
    const result = await request(live.hooks, { sessionID: id })
    picks.push(result.body.model)
    await respond(live.hooks, { sessionID: id })
  }
  // 已知失败垫底：健康的模型存在时，不碰它。
  assert.deepEqual(picks, ["b-free", "c-free"])

  // b、c 也进入限额冷却后，失败档才被探测。
  await request(live.hooks, { sessionID: "cool-b" })
  await respond(live.hooks, { sessionID: "cool-b", status: 429, body: "rate limited", retryAfter: 600 })
  await request(live.hooks, { sessionID: "cool-c" })
  await respond(live.hooks, { sessionID: "cool-c", status: 429, body: "rate limited", retryAfter: 600 })

  const probe = await request(live.hooks, { sessionID: "probe" })
  assert.equal(probe.body.model, "a-free", "the demoted model is probed only when nothing healthy is available")
  await respond(live.hooks, { sessionID: "probe" })

  // 探测成功 → 升回已知可用。
  const promoted = await request(live.hooks, { sessionID: "after-promote" })
  assert.equal(promoted.body.model, "a-free", "a probed model that succeeds is promoted to the front")
  await respond(live.hooks, { sessionID: "after-promote" })
  await live.dispose?.()
})

test("最新信号获胜：成功晚于失败则重新可用，失败晚于成功则继续垫底", async (t) => {
  const env = isolate(t)
  fs.mkdirSync(env.stateDir, { recursive: true })
  const now = Date.now()
  fs.writeFileSync(
    path.join(env.stateDir, RR_FILE),
    JSON.stringify({
      version: 1,
      n: 0,
      okAt: { "a-free": now - 1_000 },
      failAt: { "a-free": now - 2_000, "b-free": now - 500 },
    }),
  )
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "latest" })
  // a：成功比失败新 → 可用；b：失败比成功新 → 垫底；c：未知 → 居中。
  assert.equal(first.body.model, "a-free")
  await respond(live.hooks, { sessionID: "latest" })
  const second = await request(live.hooks, { sessionID: "latest2" })
  assert.equal(second.body.model, "c-free", "the demoted model is skipped, unknown comes next")
  await respond(live.hooks, { sessionID: "latest2" })
  await live.dispose?.()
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

test("轮询状态：turn 递增、损坏归零、健康记忆持久化、锁争用走兜底", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-rr-unit-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, RR_FILE)
  const state = { okAt: new Map([["m", 100]]), failAt: new Map([["f", 200]]) }

  assert.equal(bumpRoundRobinTurn(file, state), 0, "first bump consumes turn 0")
  assert.equal(bumpRoundRobinTurn(file, state), 1)
  const afterBumps = readRoundRobinState(file)
  assert.equal(afterBumps.n, 2)
  assert.equal(afterBumps.okAt.get("m"), 100, "health memory persists through bumps")
  assert.equal(afterBumps.failAt.get("f"), 200)

  fs.writeFileSync(file, "{broken")
  assert.equal(readRoundRobinState(file).n, 0, "corrupt file reads as a fresh counter")
  assert.equal(bumpRoundRobinTurn(file, state), 0, "the corrupted cycle restarts at turn 0")
  assert.equal(readRoundRobinState(file).okAt.get("m"), 100, "health memory is rewritten after corruption")

  assert.equal(persistRoundRobinHealth(file, state).n, 1, "health-only persistence does not consume a turn")

  fs.mkdirSync(`${file}.lock`)
  t.after(() => {
    try {
      fs.rmdirSync(`${file}.lock`)
    } catch {}
  })
  assert.equal(bumpRoundRobinTurn(file, state, { next: () => 42 }), 42, "falls back when the lock is held")
  fs.rmdirSync(`${file}.lock`)
})

test("失败垫底有时效：超过 6 小时的失败不再压底", async (t) => {
  const env = isolate(t)
  fs.mkdirSync(env.stateDir, { recursive: true })
  fs.writeFileSync(
    path.join(env.stateDir, RR_FILE),
    JSON.stringify({ version: 1, n: 0, okAt: {}, failAt: { "a-free": Date.now() - FAIL_DEMOTE_MS - 60_000 } }),
  )
  const live = await env.start()
  const picks = []
  for (const id of ["t1", "t2"]) {
    const result = await request(live.hooks, { sessionID: id })
    picks.push(result.body.model)
    await respond(live.hooks, { sessionID: id })
  }
  // 垫底过期后 a 回到正常轮询（id 序在 b、c 之前）。
  assert.deepEqual(picks, ["a-free", "b-free"])
  await respond(live.hooks, { sessionID: "t1" })
  await respond(live.hooks, { sessionID: "t2" })
  await live.dispose?.()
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

// ---- S1：标题请求不消耗轮次、不 pin ----
test("标题请求不消耗轮询号也不 pin 会话：后续主请求仍按环首开始", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const title = await request(live.hooks, { sessionID: "t", kind: "title" })
  assert.equal(title.body.model, "a-free", "title uses the head of the healthy list")
  assert.equal(turn(env), null, "title must not write a round-robin counter")

  const other = await request(live.hooks, { sessionID: "p" })
  assert.equal(other.body.model, "a-free", "title must not consume a turn")
  assert.equal(turn(env), 1)

  const afterTitle = await request(live.hooks, { sessionID: "t" })
  assert.equal(afterTitle.body.model, "b-free", "title must not pin the session")
  assert.equal(turn(env), 2, "the session's first primary request consumes its own turn")
  await live.dispose?.()
})

test("prefer 策略下的标题请求取偏好排名第一的可用模型", async (t) => {
  const env = isolate(t, { config: { explore: 0, strategy: "prefer", prefer: ["c-free", "a-free"] } })
  const live = await env.start()
  const title = await request(live.hooks, { sessionID: "pt", kind: "title" })
  assert.equal(title.body.model, "c-free", "titles honour the prefer order under the prefer strategy")
  const primary = await request(live.hooks, { sessionID: "pt" })
  assert.equal(primary.body.model, "c-free", "the primary request is not pinned by the title either way")
  await live.dispose?.()
})

test("标题请求沿用已有粘性，失败仍照常冷却", async (t) => {
  const env = isolate(t)
  const now = Date.now()
  writeRR(env, { okAt: { "b-free": now }, failAt: {} })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "s" })
  assert.equal(first.body.model, "b-free")
  const title = await request(live.hooks, { sessionID: "s", kind: "title" })
  assert.equal(title.body.model, "b-free", "a sticky eligible model is reused for titles")
  assert.equal(turn(env), 1, "sticky/title picks must not advance the counter")

  await respond(live.hooks, { sessionID: "s", kind: "title", status: 429, body: "rate limited" })
  assert.equal(readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).has("b-free"), true, "title failures still cool")
  await live.dispose?.()
})

// ---- S2：只有持续性失败才写入健康垫底 ----
test("只有 FreeUsageLimit/model-unavailable 写入 failAt，普通 429/5xx 只冷却", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  await request(live.hooks, { sessionID: "plain" })
  await respond(live.hooks, { sessionID: "plain", status: 429, body: "rate limited", retryAfter: 600 })
  await request(live.hooks, { sessionID: "server" })
  await respond(live.hooks, { sessionID: "server", status: 500, body: "oops" })
  let rr = readRR(env)
  assert.equal(rr.failAt["a-free"], undefined, "plain 429 must not demote for six hours")
  assert.equal(rr.failAt["b-free"], undefined, "5xx must not demote for six hours")
  assert.equal(readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).size, 2, "both models are still cooled")

  const quota = await request(live.hooks, { sessionID: "quota" })
  await respond(live.hooks, { sessionID: "quota", status: 429, body: "FreeUsageLimit", retryAfter: 600 })
  rr = readRR(env)
  assert.ok(rr.failAt[quota.body.model] > 0, "quota exhaustion is a persistent failure and must be remembered")
  await live.dispose?.()
})

// ---- S3：健康记忆双向同步、成功落盘、目录裁剪、上限 ----
test("同一 state 目录的另一实例写入失败后，本实例在一次请求内采纳（无需重启）", async (t) => {
  const env = isolate(t)
  const first = await env.start()
  const second = await startPeer(env) // 启动时失败尚未发生
  await request(first.hooks, { sessionID: "writer", kind: "title" })
  await respond(first.hooks, { sessionID: "writer", kind: "title", status: 400, body: "FreeUsageLimit" })
  // 只保留健康记忆：冷却文件移除后，选择差异只能来自 failAt。
  fs.rmSync(path.join(env.stateDir, "free-rotate.cooldowns.json"))
  assert.ok(readRR(env).failAt["a-free"] > 0)

  const realNow = Date.now
  Date.now = () => realNow() + 6_000
  try {
    const picked = await request(second.hooks, { sessionID: "reader" })
    assert.equal(picked.body.model, "b-free", "the periodic refresh merges newer on-disk failures")
  } finally {
    Date.now = realNow
  }
  await first.dispose?.()
  await second.dispose?.()
})

test("成功后健康记忆在同一次 5s 刷新里落盘（即使该请求不推进轮次）", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  await request(live.hooks, { sessionID: "s" })
  await respond(live.hooks, { sessionID: "s" })
  assert.equal(readRR(env).okAt["a-free"], undefined, "success is only in memory until the refresh")

  const realNow = Date.now
  Date.now = () => realNow() + 6_000
  try {
    await request(live.hooks, { sessionID: "s", kind: "title" })
  } finally {
    Date.now = realNow
  }
  assert.ok(readRR(env).okAt["a-free"] > 0, "healthDirty successes are persisted by the periodic refresh")
  await live.dispose?.()
})

test("非空目录载入时裁掉幽灵模型的健康记忆，并立即落盘", async (t) => {
  const env = isolate(t)
  const now = Date.now()
  writeRR(env, { okAt: { "ghost-free": now, "a-free": now - 1 }, failAt: { "ghost-free": now } })
  const live = await env.start()
  await request(live.hooks, { sessionID: "p" })
  const rr = readRR(env)
  assert.equal(rr.okAt["ghost-free"], undefined, "unknown model id must be pruned from okAt")
  assert.equal(rr.failAt["ghost-free"], undefined, "unknown model id must be pruned from failAt")
  assert.ok(rr.okAt["a-free"] > 0, "known health entries survive")
  await live.dispose?.()
})

test("健康记忆表上限 200 条，保留时间戳最新的条目", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-rr-cap-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, RR_FILE)
  const okAt = {}
  const failAt = {}
  for (let i = 0; i < 250; i++) {
    okAt[`m-${i}`] = i + 1
    failAt[`m-${i}`] = 1_000 + i
  }
  fs.writeFileSync(file, JSON.stringify({ version: 1, n: 0, okAt, failAt }))
  const state = readRoundRobinState(file)
  assert.equal(state.okAt.size, 200)
  assert.equal(state.failAt.size, 200)
  assert.equal(state.okAt.get("m-249"), 250, "the newest success survives")
  assert.equal(state.failAt.get("m-249"), 1_249)
  assert.equal(state.okAt.has("m-0"), false, "the oldest success is dropped")
})

// ---- S4 / 审计缺口：续接与计数兜底必须给出不同答案 ----
test("重试续接从失败模型的下一个继续，与轮询计数兜底给出不同模型", async (t) => {
  const env = isolate(t)
  const now = Date.now()
  // 健康环顺序 b -> c -> a；上一模型是 b，计数兜底（turn 1）会给出 a。
  writeRR(env, { n: 0, okAt: { "b-free": now + 2, "c-free": now + 1, "a-free": now }, failAt: {} })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "cont" })
  assert.equal(first.body.model, "b-free")
  await respond(live.hooks, { sessionID: "cont", status: 429, body: "rate limited", retryAfter: 600 })
  assert.equal(turn(env), 1)

  const retry = await request(live.hooks, { sessionID: "cont" })
  assert.equal(retry.body.model, "c-free", "continuation must follow the ring, not the counter fallback (a-free)")
  assert.equal(turn(env), 1, "a continuation must not consume a turn")
  await live.dispose?.()
})

test("重试续接绝不回到上一个模型，即使其余候选都已垫底", async (t) => {
  const env = isolate(t)
  const now = Date.now()
  writeRR(env, {
    n: 0,
    okAt: { "a-free": now, "b-free": now + 1, "c-free": now },
    failAt: { "a-free": now + 2, "c-free": now + 2 },
  })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "d" })
  assert.equal(first.body.model, "b-free", "only b is healthy")
  // 普通 400 清除粘性但不冷却 b：此时 b 仍在健康档且在冷却表之外。
  await respond(live.hooks, { sessionID: "d", status: 400, body: "invalid request" })

  const retry = await request(live.hooks, { sessionID: "d" })
  assert.equal(retry.body.model, "a-free", "the ring walk must skip prev itself (b-free)")
  await live.dispose?.()
})

// ---- S5 / S6：溢出记账与被垫底的粘性 ----
test("溢出尝试也记账：失败后沿 lastModel 续接，不重新开一轮", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, contextReserve: 100 },
    models: [model("big-free", { limit: { context: 100_000, output: 8_000 } }), model("small-free", { limit: { context: 16_000, output: 8_000 } })],
  })
  const live = await env.start()
  const bigBody = { model: "free-rotate", messages: [{ role: "user", content: "x".repeat(600_000) }] }
  const first = await request(live.hooks, { sessionID: "ov", body: bigBody })
  assert.equal(first.body.model, "big-free")
  assert.equal(turn(env), null, "overflow attempt is not a round-robin turn")

  await respond(live.hooks, { sessionID: "ov", status: 429, body: "rate limited" })
  const next = await request(live.hooks, { sessionID: "ov" })
  assert.equal(next.body.model, "small-free")
  assert.equal(turn(env), null, "the follow-up continues from lastModel instead of starting a new round")
  await live.dispose?.()
})

test("被垫底的粘性模型不再被沿用，正常选择重新钉一个健康模型", async (t) => {
  const env = isolate(t)
  const now = Date.now()
  writeRR(env, { okAt: { "a-free": now - 1_000 }, failAt: {} })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "s" })
  assert.equal(first.body.model, "a-free")
  await respond(live.hooks, { sessionID: "s" })

  // 另一进程把 a 标为持续失败，但没有冷却它。
  writeRR(env, { n: 1, okAt: { "a-free": now - 1_000 }, failAt: { "a-free": now + 1_000 } })
  const realNow = Date.now
  Date.now = () => realNow() + 6_000
  try {
    const second = await request(live.hooks, { sessionID: "s" })
    assert.equal(second.body.model, "b-free", "a demoted sticky model must fall through to a healthy model")
  } finally {
    Date.now = realNow
  }
  await live.dispose?.()
})
