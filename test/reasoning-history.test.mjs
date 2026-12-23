import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// 文件级兜底：整个测试进程的 XDG 状态都指向临时目录，任何未隔离的写入都绝不触碰真实状态。
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-reasoning-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-reasoning-fileguard", "home")
fs.mkdirSync(process.env.HOME, { recursive: true })
// 默认桩抛网络错误 → 插件回退原响应；每个用例按需替换成可编程的桩。
globalThis.fetch = async () => {
  throw new TypeError("fetch failed")
}

const pluginPath = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js")).href
const { default: plugin, sanitizeAssistantHistory } = await import(pluginPath)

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
const THREE = [model("a-free"), model("b-free"), model("c-free")]

function isolate(t, { config = {}, models = THREE } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-reasoning-"))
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
  t.after(() => {
    globalThis.fetch = async () => {
      throw new TypeError("fetch failed")
    }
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
  const stateDir = path.join(stateHome, "opencode", "free-rotate")
  const logFile = path.join(stateDir, "free-rotate.log")
  return { root, project, stateDir, logFile, hooks, start }
}

// 可编程的 fetch 桩：按调用顺序返回脚本里的响应；记录每次内部重试发出的请求体。
function scriptedFetch(script) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: typeof init.body === "string" ? JSON.parse(init.body) : null })
    const step = script[calls.length - 1] ?? script[script.length - 1]
    if (step instanceof Error) throw step
    if (typeof step === "function") return step(url, init)
    const { status = 200, body = "ok", headers: h } = step
    return new Response(body, { status, headers: h })
  }
  return calls
}

async function request(hooks, { sessionID = "s1", kind = "primary", body, requestID } = {}) {
  const payload = body ?? { model: "free-rotate", messages: [{ role: "user", content: "hello" }] }
  const headers = { "content-type": "application/json", authorization: "Bearer sk-test-secret-token-DO-NOT-LOG" }
  const event = {
    request: new Request("http://localhost/v1/chat/completions", { method: "POST", headers, body: JSON.stringify(payload) }),
    sessionID,
    kind,
    ...(requestID ? { requestID } : {}),
  }
  await hooks["http.request"](event)
  return event
}

async function respond(hooks, event, { status, body = "err", headers } = {}) {
  const response = new Response(body, { status, headers })
  const ev = { sessionID: event.sessionID, kind: event.kind, request: event.request, response }
  await hooks["http.response"](ev)
  return ev
}

const logText = (env) => fs.readFileSync(env.logFile, "utf8")

// 模拟上一轮 nemotron 会话留下的 assistant 历史：带跨协议的 reasoning_details，
// 以及所有必须原样保留的字段。每个用例 structuredClone 一份独立使用。
const baseBody = () => ({
  model: "free-rotate",
  messages: [
    { role: "system", content: "be brief" },
    { role: "user", content: "what's the weather in Paris?" },
    {
      role: "assistant",
      content: "Let me check the weather tool.",
      reasoning_details: [{ type: "reasoning.text", text: "scratchpad signed by the previous protocol" }],
      reasoning_content: "user wants current weather; call the tool",
      provider_metadata: { upstream: { session: "host-owned" } },
    },
    {
      role: "assistant",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "weather", arguments: '{"city":"Paris"}' } }],
      reasoning_details: { opaque: "non-array shape must be removed too" },
    },
    { role: "tool", tool_call_id: "call_1", content: "sunny, 22C" },
    {
      role: "user",
      content: "thanks — and tomorrow?",
      // 对抗性输入：reasoning_details 出现在非 assistant 条目上也不许剥。
      reasoning_details: [{ type: "reasoning.text", text: "not an assistant entry" }],
    },
  ],
})

// ---- helper 单元行为 ----

test("helper：只删 assistant 顶层的 reasoning_details，其余字段与消息原样保留（copy-on-write）", () => {
  const body = baseBody()
  const pristine = structuredClone(body)
  const [sys, user, asst1, asst2, tool, user2] = body.messages

  const n = sanitizeAssistantHistory(body)

  assert.equal(n, 2, "both assistant entries carried reasoning_details")
  // 历史形状不变：条目数与角色顺序原样，没有整条消息被删。
  assert.equal(body.messages.length, pristine.messages.length)
  assert.deepEqual(body.messages.map((m) => m.role), ["system", "user", "assistant", "assistant", "tool", "user"])
  // copy-on-write：被清洗的条目是新对象；其余条目保持原引用。
  assert.notEqual(body.messages[2], asst1)
  assert.notEqual(body.messages[3], asst2)
  for (const [i, ref] of [[0, sys], [1, user], [4, tool], [5, user2]]) {
    assert.equal(body.messages[i], ref, `entry ${i} keeps its identity`)
  }
  // 只删 reasoning_details；同层 reasoning_content、宿主 provider_metadata、
  // content、tool_calls 全部保留（tool_calls 连引用都不换）。
  assert.equal(body.messages[2].reasoning_details, undefined)
  assert.equal(body.messages[3].reasoning_details, undefined)
  assert.equal(body.messages[2].reasoning_content, pristine.messages[2].reasoning_content)
  assert.deepEqual(body.messages[2].provider_metadata, pristine.messages[2].provider_metadata)
  assert.equal(body.messages[2].content, pristine.messages[2].content)
  assert.equal(body.messages[3].tool_calls, asst2.tool_calls)
  // 调用方持有的原 message 对象未被原地修改。
  assert.deepEqual(asst1, pristine.messages[2])
  assert.deepEqual(asst2, pristine.messages[3])
})

test("helper：幂等 — 清洗后再清洗一次完全 no-op（不重建数组、不换引用）", () => {
  const body = baseBody()
  assert.equal(sanitizeAssistantHistory(body), 2)
  const snapshot = structuredClone(body)
  const messagesRef = body.messages
  const firstAssistantRef = body.messages[2]
  assert.equal(sanitizeAssistantHistory(body), 0, "a second pass finds nothing left to remove")
  assert.equal(body.messages, messagesRef)
  assert.equal(body.messages[2], firstAssistantRef)
  assert.deepEqual(body, snapshot)
})

test("helper：Responses input 形状完全 no-op — assistant 消息与 reasoning 项都不碰", () => {
  const input = [
    { type: "reasoning", summary: "signed by the previous protocol" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }], reasoning_details: [{ type: "reasoning.text", text: "keep me" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
  ]
  const body = { model: "free-rotate", input }
  const snapshot = structuredClone(body)
  assert.equal(sanitizeAssistantHistory(body), 0)
  assert.deepEqual(body, snapshot)
  // 即使混合体里同时有 messages，input 存在即视为 Responses 形状，整条短路。
  const hybrid = { model: "free-rotate", input: "plain", messages: [{ role: "assistant", reasoning_details: [] }] }
  const hybridSnapshot = structuredClone(hybrid)
  assert.equal(sanitizeAssistantHistory(hybrid), 0)
  assert.deepEqual(hybrid, hybridSnapshot)
})

test("helper：assistant-only 范围 — user/tool 上的 reasoning_details 与嵌套/同名字段一律不剥", () => {
  const body = {
    model: "free-rotate",
    messages: [
      { role: "user", content: "hi", reasoning_details: [{ type: "reasoning.text", text: "not mine to strip" }] },
      { role: "tool", tool_call_id: "t", content: "ok", reasoning_details: null },
      null,
      {
        role: "assistant",
        content: [{ type: "text", text: "hi", reasoning: "nested in a content part" }],
        metadata: { reasoning: { kept: true } },
        reasoning: "plain sibling",
        reasoning_opaque: "opaque-blob",
        reasoning_details: { shape: "object" },
      },
    ],
  }
  assert.equal(sanitizeAssistantHistory(body), 1)
  // user/tool 条目原样：即使它们带着 reasoning_details（未被事故点名）。
  assert.deepEqual(body.messages[0], { role: "user", content: "hi", reasoning_details: [{ type: "reasoning.text", text: "not mine to strip" }] })
  assert.deepEqual(body.messages[1], { role: "tool", tool_call_id: "t", content: "ok", reasoning_details: null })
  assert.equal(body.messages[2], null, "null entries are skipped, not dropped")
  const asst = body.messages[3]
  assert.equal(asst.reasoning_details, undefined, "the one field named by the incident is gone")
  assert.equal(asst.reasoning, "plain sibling")
  assert.equal(asst.reasoning_opaque, "opaque-blob", "reasoning_opaque is not named by the incident: preserved")
  assert.equal(asst.content[0].reasoning, "nested in a content part", "nested reasoning fields are never touched")
  assert.deepEqual(asst.metadata, { reasoning: { kept: true } })
})

test("helper：畸形输入全部 no-op", () => {
  assert.equal(sanitizeAssistantHistory(null), 0)
  assert.equal(sanitizeAssistantHistory(undefined), 0)
  assert.equal(sanitizeAssistantHistory("messages"), 0)
  assert.equal(sanitizeAssistantHistory([]), 0)
  assert.equal(sanitizeAssistantHistory({}), 0)
  assert.equal(sanitizeAssistantHistory({ messages: "nope" }), 0)
  const body = { model: "m", messages: [{ role: "assistant", content: "already clean" }] }
  assert.equal(sanitizeAssistantHistory(body), 0)
})

// ---- 首发路由（http.request 钩子）----

test("首发路由：event.request 里的 assistant reasoning_details 被剥除，其余历史原样送达", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  scriptedFetch([{ status: 200, body: "unused" }])
  const body = baseBody()
  const pristine = structuredClone(body)
  const event = await request(live.hooks, { sessionID: "first", body })

  const out = JSON.parse(await event.request.text())
  assert.equal(out.model, "a-free")
  assert.equal(out.messages[2].reasoning_details, undefined)
  assert.equal(out.messages[3].reasoning_details, undefined)
  assert.equal(out.messages[2].reasoning_content, pristine.messages[2].reasoning_content)
  assert.deepEqual(out.messages[2].provider_metadata, pristine.messages[2].provider_metadata)
  assert.equal(out.messages[2].content, pristine.messages[2].content)
  assert.deepEqual(out.messages[3].tool_calls, pristine.messages[3].tool_calls)
  assert.deepEqual(out.messages[4], pristine.messages[4], "tool message untouched")
  assert.deepEqual(out.messages[5], pristine.messages[5], "user message untouched — assistant-only scope")
  assert.match(logText(env), /REQ_SANITIZE reasoning_details n=2 model=a-free/, "the sanitizer logs once for the first send")
  await live.dispose?.()
})

// ---- 内部重试（模板逐跳重解析）----

test("内部重试：模板逐跳重解析后同样清洗 — reasoning_details 不发给下一个模型", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const calls = scriptedFetch([{ status: 200, body: "from-b" }])
  const body = baseBody()
  const pristine = structuredClone(body)
  const first = await request(live.hooks, { sessionID: "retry1", body })
  assert.equal(JSON.parse(await first.request.text()).model, "a-free")
  const ev = await respond(live.hooks, first, { status: 503, body: "service unavailable" })

  assert.equal(await ev.response.text(), "from-b")
  assert.equal(calls[0].body.model, "b-free")
  assert.equal(calls[0].body.messages[2].reasoning_details, undefined)
  assert.equal(calls[0].body.messages[3].reasoning_details, undefined)
  assert.equal(calls[0].body.messages[2].reasoning_content, pristine.messages[2].reasoning_content)
  assert.deepEqual(calls[0].body.messages[2].provider_metadata, pristine.messages[2].provider_metadata)
  assert.deepEqual(calls[0].body.messages[3].tool_calls, pristine.messages[3].tool_calls)
  assert.deepEqual(calls[0].body.messages[5], pristine.messages[5])
  const sanitizeLines = logText(env).match(/REQ_SANITIZE/g) ?? []
  assert.equal(sanitizeLines.length, 2, "the same shared sanitizer ran on the first send and on the internal retry")
  await live.dispose?.()
})

test("内部重试两跳：每一跳都从原始模板重新清洗，逐跳幂等", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const calls = scriptedFetch([
    { status: 503, body: "service unavailable" },
    { status: 200, body: "from-c" },
  ])
  const first = await request(live.hooks, { sessionID: "retry2", body: baseBody() })
  const ev = await respond(live.hooks, first, { status: 503, body: "service unavailable" })
  assert.equal(await ev.response.text(), "from-c")
  assert.deepEqual(calls.map((c) => c.body.model), ["b-free", "c-free"])
  for (const [i, call] of calls.entries()) {
    for (const idx of [2, 3]) {
      assert.equal(call.body.messages[idx].reasoning_details, undefined, `hop ${i + 1}: assistant #${idx} sanitized`)
    }
    assert.ok(call.body.messages[2].reasoning_content && call.body.messages[3].tool_calls, `hop ${i + 1}: history otherwise intact`)
  }
  await live.dispose?.()
})

test("Responses 形状：assistant 消息与 reasoning 项在首发与内部重试都原样保留", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const calls = scriptedFetch([{ status: 200, body: "responses-ok" }])
  const input = [
    { type: "reasoning", summary: "signed by the previous protocol" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }], reasoning_details: [{ type: "reasoning.text", text: "keep me" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
  ]
  const first = await request(live.hooks, { sessionID: "resp", body: { model: "free-rotate", input } })
  const ev = await respond(live.hooks, first, { status: 503, body: "service unavailable" })
  assert.equal(await ev.response.text(), "responses-ok")
  assert.equal(calls[0].body.model, "b-free")
  assert.deepEqual(calls[0].body.input, input, "input items — including the reasoning item — arrive verbatim")
  assert.equal(logText(env).includes("REQ_SANITIZE"), false, "nothing to sanitize in the Responses shape")
  await live.dispose?.()
})

test("没有 reasoning_details 的历史：完全旁路 — 只换模型名，不产生清洗日志", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  scriptedFetch([{ status: 200, body: "unused" }])
  const body = { model: "free-rotate", messages: [{ role: "user", content: "hello" }] }
  const event = await request(live.hooks, { sessionID: "clean", body })
  const out = JSON.parse(await event.request.text())
  assert.equal(out.model, "a-free")
  assert.deepEqual(out.messages, [{ role: "user", content: "hello" }])
  assert.equal(logText(env).includes("REQ_SANITIZE"), false)
  await live.dispose?.()
})
