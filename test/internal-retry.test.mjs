import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// 文件级兜底：整个测试进程的 XDG 状态都指向临时目录，任何未隔离的写入都绝不触碰真实状态。
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-internal-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-internal-fileguard", "home")
fs.mkdirSync(process.env.HOME, { recursive: true })
// 默认桩抛网络错误 → 插件回退原响应；每个用例按需替换成可编程的桩。
globalThis.fetch = async () => {
  throw new TypeError("fetch failed")
}

const pluginPath = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js")).href
const { default: plugin, readCooldowns } = await import(pluginPath)

const AUTH = "sk-test-secret-token-DO-NOT-LOG"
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-internal-"))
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
  const cooldownFile = path.join(stateDir, "free-rotate.cooldowns.json")
  const rrFile = path.join(stateDir, "free-rotate.round-robin.json")
  return { root, project, stateDir, logFile, cooldownFile, rrFile, hooks, start }
}

// 可编程的 fetch 桩：按调用顺序返回脚本里的响应；记录每次调用的 url/init。
function scriptedFetch(script) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init.headers)
    calls.push({ url, init, headers, body: typeof init.body === "string" ? JSON.parse(init.body) : null })
    const step = script[calls.length - 1] ?? script[script.length - 1]
    if (step instanceof Error) throw step
    if (typeof step === "function") return step(url, init)
    const { status = 200, body = "ok", headers: h } = step
    return new Response(body, { status, headers: h })
  }
  return calls
}

async function request(hooks, { sessionID = "s1", kind = "primary", body, requestID, signal, gzip = false } = {}) {
  const payload = body ?? { model: "free-rotate", messages: [{ role: "user", content: "hello" }] }
  let text = JSON.stringify(payload)
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${AUTH}`,
    "x-opencode-org-id": "wrk_test",
  }
  if (gzip) {
    const bytes = new TextEncoder().encode(text)
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))
    text = await new Response(stream).arrayBuffer()
    headers["content-encoding"] = "gzip"
  }
  const event = {
    request: new Request("http://localhost/v1/chat/completions", { method: "POST", headers, body: text, ...(signal ? { signal } : {}) }),
    sessionID,
    kind,
    ...(requestID ? { requestID } : {}),
  }
  await hooks["http.request"](event)
  return event
}

async function respond(hooks, event, { status, body = "err", headers, requestID } = {}) {
  const response = new Response(body, { status, headers })
  const ev = { sessionID: event.sessionID, kind: event.kind, request: event.request, ...(requestID ? { requestID } : {}), response }
  await hooks["http.response"](ev)
  return ev
}

const logText = (env) => fs.readFileSync(env.logFile, "utf8")

test("429 后内部换模型成功：宿主只看到 B 的 200，头原样转发、不进日志，A 按 Retry-After 冷却", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const calls = scriptedFetch([{ status: 200, body: "from-b" }])
  const first = await request(live.hooks, { sessionID: "rot" })
  assert.equal(JSON.parse(await first.request.text()).model, "a-free")
  const before = Date.now()
  const ev = await respond(live.hooks, first, { status: 429, body: "Free usage limit reached", headers: { "retry-after": "120" } })

  assert.equal(await ev.response.text(), "from-b", "the host receives model B's successful response")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "http://localhost/v1/chat/completions", "the original URL is reused verbatim")
  assert.equal(calls[0].headers.get("authorization"), `Bearer ${AUTH}`, "auth header forwarded verbatim")
  assert.equal(calls[0].headers.get("x-opencode-org-id"), "wrk_test")
  assert.equal(calls[0].headers.has("content-length"), false, "stale content-length is dropped")
  assert.equal(calls[0].headers.has("content-encoding"), false, "content-encoding is dropped")
  assert.equal(calls[0].body.model, "b-free", "the re-issue targets the next model")
  assert.equal(calls[0].init.redirect, "error", "redirects are refused")
  const cooled = readCooldowns(env.cooldownFile).get("a-free")
  assert.ok(cooled && cooled.until > before + 100_000 && cooled.until < before + 130_000, "A is cooled per Retry-After")
  assert.equal(cooled.reason, "FreeUsageLimit")
  const log = logText(env)
  assert.match(log, /INTERNAL_RETRY_OK kind=primary from=a-free to=b-free/)
  assert.ok(!log.includes(AUTH), "the credential value never reaches the log")
  const second = await request(live.hooks, { sessionID: "rot" })
  assert.equal(JSON.parse(await second.request.text()).model, "b-free", "stickiness follows the model that actually served the request")
  await live.dispose?.()
})

test("连续失败：429 → 429 → 第三个模型成功，前两个都被冷却", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  // A 的失败来自 respond（不经桩）；桩按顺序服务 B、C。
  const calls = scriptedFetch([
    { status: 429, body: "Free usage limit reached" },
    { status: 200, body: "from-c" },
  ])
  const first = await request(live.hooks, { sessionID: "chain" })
  const ev = await respond(live.hooks, first, { status: 429, body: "Free usage limit reached" })
  assert.equal(await ev.response.text(), "from-c")
  assert.deepEqual(calls.map((c) => c.body.model), ["b-free", "c-free"], "the walk visits b then c, never a again")
  const cooled = readCooldowns(env.cooldownFile)
  assert.ok(cooled.has("a-free") && cooled.has("b-free") && !cooled.has("c-free"))
  await live.dispose?.()
})

test("全部不可用：合成带最早恢复时间的错误，宿主 retry 钩子对它不重试", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  scriptedFetch([{ status: 429, body: "Free usage limit reached", headers: { "retry-after": "300" } }])
  const first = await request(live.hooks, { sessionID: "all" })
  const ev = await respond(live.hooks, first, { status: 429, body: "Free usage limit reached", headers: { "retry-after": "300" } })
  const payload = await ev.response.json()
  assert.equal(payload.error.code, "free_rotate_no_free_model")
  assert.ok(payload.error.retry_at, "the synthesized error carries the earliest recovery time")
  const retryEvent = {
    sessionID: "all",
    kind: "primary",
    attempt: 1,
    model: { providerID: "opencode", id: "free-rotate" },
    error: { status: 400, type: "provider.invalid-request", message: payload.error.message },
  }
  await live.hooks.retry(retryEvent)
  assert.deepEqual(retryEvent.decision, { retry: false }, "the host does not burn retries on the synthesized error")
  assert.match(logText(env), /INTERNAL_RETRY_EXHAUSTED/)
  await live.dispose?.()
})

test("内部 fetch 网络错误：原失败响应原样交回（同一对象），退回宿主路径", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  scriptedFetch([new TypeError("fetch failed")])
  const first = await request(live.hooks, { sessionID: "net" })
  const original = new Response("rate limited", { status: 429 })
  const ev = { sessionID: "net", kind: "primary", request: first.request, response: original }
  await live.hooks["http.response"](ev)
  assert.equal(ev.response, original, "the original response object is handed back untouched")
  assert.match(logText(env), /INTERNAL_RETRY_FALLBACK reason=network/)
  assert.ok(readCooldowns(env.cooldownFile).has("a-free"), "the failed model was still cooled before the attempt")
  const next = await request(live.hooks, { sessionID: "net" })
  assert.equal(JSON.parse(await next.request.text()).model, "b-free", "the host path continues from the failed model's next")
  await live.dispose?.()
})

test("原请求已中止：不发起内部重试，原响应原样交回", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const calls = scriptedFetch([{ status: 200 }])
  const ac = new AbortController()
  const first = await request(live.hooks, { sessionID: "abort", signal: ac.signal })
  ac.abort()
  const original = new Response("rate limited", { status: 429 })
  const ev = { sessionID: "abort", kind: "primary", request: first.request, response: original }
  await live.hooks["http.response"](ev)
  assert.equal(calls.length, 0, "no request is re-issued after the user aborted")
  assert.equal(ev.response, original)
  await live.dispose?.()
})

test("上下文溢出不内部重试：交给宿主压缩", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const calls = scriptedFetch([{ status: 200 }])
  const first = await request(live.hooks, { sessionID: "ov" })
  const ev = await respond(live.hooks, first, { status: 400, body: "Your request resulted in more tokens than this model's maximum context length allows." })
  assert.equal(calls.length, 0)
  assert.equal(await ev.response.text(), "Your request resulted in more tokens than this model's maximum context length allows.")
  assert.equal(readCooldowns(env.cooldownFile).size, 0)
  await live.dispose?.()
})

test("不支持的参数不内部重试：沿用剥离后重试同一模型的宿主路径", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const calls = scriptedFetch([{ status: 200 }])
  const first = await request(live.hooks, { sessionID: "param", body: { model: "free-rotate", messages: [{ role: "user", content: "hi" }], reasoningEffort: "high" } })
  const ev = await respond(live.hooks, first, {
    status: 400,
    body: JSON.stringify({ error: { message: "Validation: Unsupported parameter(s): `reasoningEffort`" } }),
  })
  assert.equal(calls.length, 0)
  assert.equal(ev.response.status, 400)
  const retryEvent = { sessionID: "param", kind: "primary", attempt: 1, model: { providerID: "opencode", id: "free-rotate" }, error: { status: 400, message: "Validation: Unsupported parameter(s): `reasoningEffort`" } }
  await live.hooks.retry(retryEvent)
  assert.deepEqual(retryEvent.decision, { retry: true, delay: 7 }, "the host path still retries the same model after stripping")
  await live.dispose?.()
})

test("internalRetry:false：不发起内部重试，行为与 v0.4.x 一致", async (t) => {
  const env = isolate(t, { config: { internalRetry: false } })
  const live = await env.start()
  const calls = scriptedFetch([{ status: 200 }])
  const first = await request(live.hooks, { sessionID: "off" })
  const ev = await respond(live.hooks, first, { status: 429, body: "Free usage limit reached" })
  assert.equal(calls.length, 0)
  assert.equal(await ev.response.text(), "Free usage limit reached", "the original failure reaches the host")
  const next = await request(live.hooks, { sessionID: "off" })
  assert.equal(JSON.parse(await next.request.text()).model, "b-free")
  await live.dispose?.()
})

test("5xx 也内部重试到下一个模型", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const calls = scriptedFetch([{ status: 200, body: "ok-after-503" }])
  const first = await request(live.hooks, { sessionID: "five" })
  const ev = await respond(live.hooks, first, { status: 503, body: "service unavailable" })
  assert.equal(await ev.response.text(), "ok-after-503")
  assert.equal(calls[0].body.model, "b-free")
  assert.equal(readCooldowns(env.cooldownFile).get("a-free").reason, "http-503")
  await live.dispose?.()
})

test("模型不可用（400）也内部重试，且不可用历史记录了 A", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const calls = scriptedFetch([{ status: 200, body: "ok-after-unavailable" }])
  const first = await request(live.hooks, { sessionID: "unav" })
  const ev = await respond(live.hooks, first, { status: 400, body: "Model is unavailable." })
  assert.equal(await ev.response.text(), "ok-after-unavailable")
  assert.equal(calls[0].body.model, "b-free")
  const history = JSON.parse(fs.readFileSync(env.cooldownFile, "utf8")).unavailableHistory
  assert.equal(history["a-free"].count, 1)
  await live.dispose?.()
})

test("标题请求内部重试：不写粘性、不消耗轮询号", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  scriptedFetch([{ status: 200, body: "title-ok" }])
  const first = await request(live.hooks, { sessionID: "t", kind: "title" })
  const ev = await respond(live.hooks, first, { status: 429, body: "Free usage limit reached" })
  assert.equal(await ev.response.text(), "title-ok")
  assert.equal(fs.existsSync(env.rrFile) ? JSON.parse(fs.readFileSync(env.rrFile, "utf8")).n : 0, 0, "a title retry never consumes a turn")
  const primary = await request(live.hooks, { sessionID: "t" })
  assert.equal(JSON.parse(await primary.request.text()).model, "b-free", "the title retry did not pin the session; the primary request takes the ring head")
  await live.dispose?.()
})

test("Responses API 形状：内部重试保留 input，只换 model", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const calls = scriptedFetch([{ status: 200, body: "responses-ok" }])
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }]
  const first = await request(live.hooks, { sessionID: "resp", body: { model: "free-rotate", input } })
  const ev = await respond(live.hooks, first, { status: 429, body: "Free usage limit reached" })
  assert.equal(await ev.response.text(), "responses-ok")
  assert.deepEqual(calls[0].body.input, input)
  assert.equal(calls[0].body.model, "b-free")
  assert.equal(calls[0].body.stream_options, undefined, "Responses requests never get the chat-only include_usage field")
  await live.dispose?.()
})

test("原请求经 gzip：模板是明文，内部重试的请求不带 content-encoding", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const calls = scriptedFetch([{ status: 200, body: "gunzipped-ok" }])
  const first = await request(live.hooks, { sessionID: "gz", gzip: true, body: { model: "free-rotate", messages: [{ role: "user", content: "hello" }], stream: true } })
  const ev = await respond(live.hooks, first, { status: 429, body: "Free usage limit reached" })
  assert.equal(await ev.response.text(), "gunzipped-ok")
  assert.equal(calls[0].headers.has("content-encoding"), false)
  assert.equal(calls[0].body.model, "b-free")
  assert.equal(calls[0].body.stream_options.include_usage, true, "the shared body preparation applies to the re-issue too")
  await live.dispose?.()
})

test("歧义响应不触发内部重试", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const calls = scriptedFetch([{ status: 200 }])
  await request(live.hooks, { sessionID: "amb", requestID: "r1" })
  await request(live.hooks, { sessionID: "amb", requestID: "r2" })
  const ev = await respond(live.hooks, { sessionID: "amb", kind: "primary", request: new Request("http://localhost/", { method: "POST", body: "{}" }) }, { status: 429, body: "rate limited" })
  assert.equal(calls.length, 0, "an unattributable response is never re-issued")
  assert.equal(ev.response.status, 429)
  await live.dispose?.()
})

test("没有装得下的候选（溢出）：即使桩可用也不内部重发，原响应交回宿主走压缩", async (t) => {
  const env = isolate(t, {
    config: { contextReserve: 100 },
    models: [model("big-free", { limit: { context: 100_000, output: 8_000 } }), model("small-free", { limit: { context: 16_000, output: 8_000 } })],
  })
  const live = await env.start()
  const calls = scriptedFetch([{ status: 200, body: "should-never-be-used" }])
  const first = await request(live.hooks, { sessionID: "ov2", body: { model: "free-rotate", messages: [{ role: "user", content: "x".repeat(600_000) }] } })
  assert.equal(JSON.parse(await first.request.text()).model, "big-free", "the oversized request is handed to the widest model")
  const ev = await respond(live.hooks, first, { status: 429, body: "rate limited" })
  assert.equal(calls.length, 0, "an oversized request is never re-issued to a model whose window cannot fit it")
  assert.equal(await ev.response.text(), "rate limited", "the original failure reaches the host so its compaction path can run")
  assert.match(logText(env), /INTERNAL_RETRY_FALLBACK reason=overflow/)
  await live.dispose?.()
})

test("纵深防御：即使有代码把请求头写进日志，脱敏也会抹掉凭据", async () => {
  const { redactSecrets } = await import(pluginPath)
  assert.ok(!redactSecrets(`auth=Bearer ${AUTH} x-opencode-org-id=wrk_test`).includes(AUTH))
  assert.ok(!redactSecrets(`authorization: Bearer ${AUTH}`).includes(AUTH))
  assert.ok(!redactSecrets(`hdr ${AUTH}`).includes(AUTH), "a bare token is redacted too")
})

test("内部重试时下一个模型返回不可重试结果：交给宿主路径（剥离后重试同一模型）", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const calls = scriptedFetch([{ status: 400, body: JSON.stringify({ error: { message: "Validation: Unsupported parameter(s): `reasoningEffort`" } }) }])
  const first = await request(live.hooks, { sessionID: "mixed", body: { model: "free-rotate", messages: [{ role: "user", content: "hi" }], reasoningEffort: "high" } })
  const ev = await respond(live.hooks, first, { status: 429, body: "Free usage limit reached" })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.model, "b-free")
  assert.equal(ev.response.status, 400, "B's non-retryable answer is handed to the host")
  assert.match(logText(env), /INTERNAL_RETRY kind=primary from=a-free to=b-free reason=unsupported status=400/)
  const retryEvent = { sessionID: "mixed", kind: "primary", attempt: 1, model: { providerID: "opencode", id: "free-rotate" }, error: { status: 400, message: "Validation: Unsupported parameter(s): `reasoningEffort`" } }
  await live.hooks.retry(retryEvent)
  assert.deepEqual(retryEvent.decision, { retry: true, delay: 7 }, "the host path still strips and retries B")
  const next = await request(live.hooks, { sessionID: "mixed", body: { model: "free-rotate", messages: [{ role: "user", content: "hi" }], reasoningEffort: "high" } })
  const nextBody = JSON.parse(await next.request.text())
  assert.equal(nextBody.model, "b-free")
  assert.equal(nextBody.reasoningEffort, undefined, "the parameter B rejected is stripped for B only")
  await live.dispose?.()
})
