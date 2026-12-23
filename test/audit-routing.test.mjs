import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// 文件级兜底：整个测试进程的 XDG 状态都指向临时目录。
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-audit-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-audit-fileguard", "home")
fs.mkdirSync(process.env.HOME, { recursive: true })
globalThis.fetch = async () => {
  throw new TypeError("fetch failed")
}

const pluginPath = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js")).href
const { default: plugin, readCooldowns } = await import(pluginPath)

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

function isolate(t, { config = {}, models, rr = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-audit-"))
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
  fs.writeFileSync(path.join(project, ".opencode", "free-rotate.json"), JSON.stringify({ prefer: ["a-free", "b-free", "c-free"], retryDelayMs: 7, ...config }))
  const stateDir = path.join(stateHome, "opencode", "free-rotate")
  fs.mkdirSync(stateDir, { recursive: true })
  const rrFile = path.join(stateDir, "free-rotate.round-robin.json")
  const cooldownFile = path.join(stateDir, "free-rotate.cooldowns.json")
  if (rr) fs.writeFileSync(rrFile, JSON.stringify({ version: 1, n: 0, okAt: {}, failAt: {}, ...rr }))
  t.after(() => {
    globalThis.fetch = async () => {
      throw new TypeError("fetch failed")
    }
    Date.now = realNow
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
    return { hooks, dispose }
  }
  return { root, project, stateDir, rrFile, cooldownFile, hooks, start }
}

const realNow = Date.now
const chat = () => ({ model: "free-rotate", messages: [{ role: "user", content: "hi" }] })
async function request(hooks, { sessionID = "s1", kind = "primary", body } = {}) {
  const event = { request: new Request("http://localhost/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? chat()) }), sessionID, kind }
  await hooks["http.request"](event)
  return event
}
const picked = async (event) => JSON.parse(await event.request.text()).model
async function respond(hooks, event, { status, body = "err", headers } = {}) {
  const ev = { sessionID: event.sessionID, kind: event.kind, request: event.request, response: new Response(body, { status, headers }) }
  await hooks["http.response"](ev)
  return ev
}

test("R1：内部重试成功后流中途出错，失败能归因到真正服务的模型并冷却它", async (t) => {
  const env = isolate(t, { models: [model("a-free"), model("b-free"), model("c-free")] })
  const live = await env.start()
  globalThis.fetch = async () => new Response("streaming-from-b", { status: 200 })
  const first = await request(live.hooks, { sessionID: "stream" })
  assert.equal(await picked(first), "a-free")
  const ev = await respond(live.hooks, first, { status: 429, body: "Free usage limit reached" })
  assert.equal(await ev.response.text(), "streaming-from-b", "internal retry succeeded on b")
  // 宿主开始读流，流中途断了：宿主触发 retry 钩子。
  const retryEvent = { sessionID: "stream", kind: "primary", attempt: 1, model: { providerID: "opencode", id: "free-rotate" }, error: { type: "provider.transport" } }
  await live.hooks.retry(retryEvent)
  const cooled = readCooldowns(env.cooldownFile)
  assert.equal(cooled.has("a-free"), true, "the original failure stays cooled")
  assert.equal(cooled.has("b-free"), true, "the model that actually served the broken stream is cooled too")
  assert.equal(cooled.get("b-free").reason, "request-timeout")
  const next = await request(live.hooks, { sessionID: "stream" })
  assert.equal(await picked(next), "c-free", "the next request rotates past the broken model instead of sticking to it")
  await live.dispose?.()
})

test("R2：标题请求的失败不改动主请求的粘性", async (t) => {
  const env = isolate(t, { models: [model("a-free"), model("b-free"), model("c-free")] })
  const live = await env.start()
  const primary = await request(live.hooks, { sessionID: "t" })
  assert.equal(await picked(primary), "a-free")
  await respond(live.hooks, primary, { status: 200 })
  const title = await request(live.hooks, { sessionID: "t", kind: "title" })
  assert.equal(await picked(title), "a-free", "the title request follows the sticky model")
  // 标题请求本身 400：冷却/解 pin 都不应影响主请求的路由状态。
  await respond(live.hooks, title, { status: 400, body: "invalid request" })
  const next = await request(live.hooks, { sessionID: "t" })
  assert.equal(await picked(next), "a-free", "the primary sticky survives a title-only failure")
  // 歧义失败同理：两条在途标题请求 + 无 id 的失败响应。
  const t1 = await request(live.hooks, { sessionID: "t", kind: "title" })
  await request(live.hooks, { sessionID: "t", kind: "title" })
  await respond(live.hooks, t1, { status: 429, body: "rate limited" })
  const after = await request(live.hooks, { sessionID: "t" })
  assert.equal(await picked(after), "a-free", "an ambiguous title failure does not unpin the primary either")
  await live.dispose?.()
})

test("R3：内部重试成功不会抹掉本跳期间别的进程记录的更新失败", async (t) => {
  const env = isolate(t, { models: [model("a-free"), model("b-free")] })
  const live = await env.start()
  // 桩在本跳进行中写入 b 的不可用历史（模拟另一进程在同一时刻探测到 b 不可用）。
  globalThis.fetch = async () => {
    const file = env.cooldownFile
    let raw = {}
    try { raw = JSON.parse(fs.readFileSync(file, "utf8")) } catch {}
    raw.unavailableHistory = { ...(raw.unavailableHistory ?? {}), "b-free": { count: 2, until: Date.now() + 60_000, failedAt: Date.now() } }
    fs.writeFileSync(file, JSON.stringify(raw))
    // 让成功明显晚于这条失败：旧实现用"成功时刻"比较会把它清掉，正确实现用"本跳开始时刻"比较会保留它。
    await new Promise((r) => setTimeout(r, 25))
    return new Response("ok", { status: 200 })
  }
  const first = await request(live.hooks, { sessionID: "hist" })
  await respond(live.hooks, first, { status: 429, body: "Free usage limit reached" })
  const history = JSON.parse(fs.readFileSync(env.cooldownFile, "utf8")).unavailableHistory
  assert.equal(history["b-free"]?.count, 2, "a failure recorded during the hop is newer than the hop start and must survive the success")
  await live.dispose?.()
})

test("R4：被裁掉的模型回到目录后重新参与健康跟踪，别的进程写的新记录不再被洗掉", async (t) => {
  const pool = [model("a-free"), model("b-free"), model("c-free")]
  const env = isolate(t, { models: pool, config: { catalogTtlMs: 1 } })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "back" })
  assert.equal(await picked(first), "a-free")
  await respond(live.hooks, first, { status: 200 })
  // 目录抖动：a 暂时消失 → 被裁剪。
  pool.splice(0, 1)
  await new Promise((r) => setTimeout(r, 5))
  const during = await request(live.hooks, { sessionID: "during" })
  assert.notEqual(await picked(during), "a-free")
  // a 回到目录；另一进程随即写入"a 最近持续失败"。
  pool.unshift(model("a-free"))
  await new Promise((r) => setTimeout(r, 5))
  fs.writeFileSync(env.rrFile, JSON.stringify({ version: 1, n: 5, okAt: {}, failAt: { "a-free": realNow() } }))
  // 第一次请求：目录刷新时 a 已回到目录，不再处于被裁状态。
  Date.now = () => realNow() + 6_000
  await request(live.hooks, { sessionID: "refresh1" })
  // 第二次请求：合并磁盘上的失败记录，a 应被垫底，会话"back"的粘性不再沿用 a。
  Date.now = () => realNow() + 12_000
  const next = await request(live.hooks, { sessionID: "back" })
  assert.notEqual(await picked(next), "a-free", "a peer's fresh failure for a returned model is kept, so the sticky model is demoted")
  const disk = JSON.parse(fs.readFileSync(env.rrFile, "utf8"))
  assert.ok(disk.failAt?.["a-free"] > 0, "the peer's record is no longer scrubbed from the shared file")
  await live.dispose?.()
})
