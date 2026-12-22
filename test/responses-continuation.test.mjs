#!/usr/bin/env node
// 续写（Responses continuation）回归：基于 OpenCode v2.5.1 真实线缆形状，
// 验证 http.request hook 对 Responses 请求字段的处理。
//
// v2.5.1 行为依据（二进制 opencode-cli v2.5.1 实测提取）：
// - Responses 请求体为 {model, input[], previous_response_id?, stream,
//   max_output_tokens, ...}（OpenAIResponses.fromRequest / Sre），不是 Chat 的
//   {messages, max_tokens}；增量续写时 input 只是尾部 delta，历史在服务端由
//   previous_response_id 串联（ResponseIdTracker.prepareUnsafe ->
//   {previousResponseId, incrementalPrompt}；WebSocket 驱动 create() 发
//   {input: delta, previous_response_id}，previous_response_not_found 时
//   recovery="retry-full"；HTTP 增量失败走 InvalidRequestError 全量回退）。
// - http.request hook 对 opencode provider 的 HTTP 请求统一触发
//   （SessionModelRequest.prepare 的 http 包装），不区分 chat/responses。
//
// 安全不变式：增量续写的 delta 无法由插件从线缆重建服务端历史。
// - 状态性请求（previous_response_id / conversation）一律显式短路：插件无法
//   确认该状态串由哪条原始连接签发，不做任何签发绑定（不读响应体、不记全局
//   issued 表、不以 sticky 放行），在选模型之前直接合成 400 短路（宿主 prepare
//   的 http 包装见 TT.response 非空即跳过真实请求并走 http.response 链）。
//   原请求体不改写、不删 ID、不发送 delta；绝不采用“删 ID 当全量发”的旧假设。
// - 合成响应带 x-free-rotate-blocked 标记，http.response 入口先行排除，
//   不得参与同 session/kind 并发请求的冷却归因。
// - 流式响应 hook 不得 await 响应体（持续未关闭流不得阻塞）；见 S7。
// - 宿主侧 HTTP 增量失败可全量回退（InvalidRequestError）、WebSocket 驱动在
//   previous_response_not_found 时 retry-full；插件侧短路只保证不发送不安全
//   增量，不承诺宿主终态行为——这不等于已解决线上截图类错误，需要上游侧修复。
// 已修复缺陷：
// R1 全量 input 超过首选小窗口模型时仍误选小模型（need 只数 body.messages）；
// R2 input 含 input_image 时仍误选纯文本模型（hasImage 只看 body.messages）；
// R3 续写换模型后仍原样转发上一模型签发的 previous_response_id（悬空串联）；
// R4 带 previous_response_id 的增量 input 本身已超小窗口时仍误选小模型；
// R5 给 Responses 流式请求注入 Chat 专属 stream_options.include_usage。
// 对照组（预期 GREEN，证明 harness 有效、并非空转 RED）：
// C1 Responses 模型改写与 max_output_tokens 上限裁剪；
// C2 同模型粘性续写保留 previous_response_id。
//
// 隔离：临时 HOME/XDG_CONFIG_HOME/XDG_STATE_HOME + mock ctx.model.list()，
// 不联网、不调用真实模型、不含任何凭据、不读取/修改用户真实配置。
// 运行：node --test test/responses-continuation.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const pluginPath = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js")).href
const { default: plugin, readCooldowns } = await import(pluginPath)

// 文件级兜底：整个测试进程的 XDG 状态都指向临时目录，任何未隔离的写入都绝不触碰真实状态。
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-responses-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-responses-fileguard", "home")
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-resp-"))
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
  return { root, home, configHome, stateHome, project, stateDir, ctx, hooks, start }
}

async function request(hooks, { sessionID = "s1", kind = "primary", body, url = "http://localhost/v1/responses" } = {}) {
  const payload = body ?? { model: "free-rotate", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }] }
  const event = {
    request: new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
    sessionID,
    kind,
    // 宿主 prepare 传入的短路响应槽位；插件显式失败时在此写入合成响应。
    response: undefined,
  }
  await hooks["http.request"](event)
  return { event, body: JSON.parse(await event.request.text()) }
}

// 安全失败断言：请求体原样未改、合成响应为不可重试类 400，且未被改写为任何模型。
function assertContinuationBlocked(result, { expectedID = "resp_blocked", expectedInputText }) {
  assert.equal(result.body.model, "free-rotate", "blocked stateful request must not be rewritten to any model")
  assert.equal(result.body.previous_response_id, expectedID, "blocked stateful request must keep the original body intact")
  assert.deepEqual(result.body.input, respInput(expectedInputText), "blocked stateful request must not send the delta anywhere")
  assert.ok(result.event.response instanceof Response, "blocked stateful request must short-circuit via event.response")
  assert.equal(result.event.response.status, 400, "blocked stateful request must fail with an explicit 400")
  assert.equal(result.event.response.headers.get("x-free-rotate-blocked"), "responses-continuation")
  return result.event.response.json().then((err) => {
    assert.equal(err.error.code, "free_rotate_continuation_blocked")
    assert.match(err.error.message, /are not forwarded/)
  })
}

// 宿主短路后真实时序：http.response 以合成响应被再次触发。插件必须在入口
// 先行排除它，不得把它归因给同 session/kind 的在途 pending（误冷却）。
async function feedSynthetic(hooks, result, { sessionID, kind = "primary" }) {
  await hooks["http.response"]({
    sessionID,
    kind,
    request: result.event.request,
    response: result.event.response,
  })
}

const respond = (hooks, { sessionID = "s1", kind = "primary", status = 200, body = "ok", retryAfter, headers = {} } = {}) =>
  hooks["http.response"]({
    sessionID,
    kind,
    response: new Response(body, { status, headers: { ...(retryAfter ? { "retry-after": String(retryAfter) } : {}), ...headers } }),
  })

// 真实 Responses 上游响应体（仅用于“响应到达”喂入；生产代码不再据此建绑定）：
// - 非流式 JSON：{id, object:"response", ...}
// - 流式 SSE：response.created（带 response.id）... response.completed
const respJSON = (id) => JSON.stringify({ id, object: "response", status: "completed" })
const respSSE = (id) =>
  [
    `data: ${JSON.stringify({ type: "response.created", response: { id, object: "response", status: "in_progress" } })}`,
    "",
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}`,
    "",
    `data: ${JSON.stringify({ type: "response.completed", response: { id, object: "response", status: "completed" } })}`,
    "",
    "data: [DONE]",
    "",
  ].join("\n")

// Responses 线缆形状（v2.5.1 OpenAIResponses.fromRequest 的产物形态）。
const respInput = (text) => [{ type: "message", role: "user", content: [{ type: "input_text", text }] }]
const LONG_TEXT = "x".repeat(100_000)

// ---- 对照组 C1：Responses 模型改写 + max_output_tokens 裁剪（当前应通过） ----
test("C1 对照：Responses 请求改写目标模型并裁剪 max_output_tokens", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free"] },
    models: [model("alpha-free", { limit: { context: 200_000, output: 8_000 } })],
  })
  const live = await env.start()
  const result = await request(live.hooks, {
    sessionID: "c1",
    body: { model: "free-rotate", input: respInput("hello"), max_output_tokens: 999_999 },
  })
  assert.equal(result.body.model, "alpha-free", "Responses body.model must be rewritten to the chosen free model")
  assert.equal(result.body.max_output_tokens, 8_000, "max_output_tokens must be capped at the chosen model output limit")
  await respond(live.hooks, { sessionID: "c1" })
  await live.dispose?.()
})

// ---- 对照组 C2：状态性请求无任何放行路径（先行全量成功也不例外）----
// 全量 turn 成功并喂入响应后，任何带 previous_response_id 的续写都必须短路：
// 不建绑定、不读响应体、不查 sticky。放行即复审否决的旧设计（全局 id 表缺
// session/connection 证据 + 流读取阻塞）。
test("C2 对照：先行全量成功后状态性续写仍一律短路", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()

  const first = await request(live.hooks, { sessionID: "c2", body: { model: "free-rotate", input: respInput("hello") } })
  assert.ok(["alpha-free", "beta-free"].includes(first.body.model), "a free model is picked")
  await respond(live.hooks, {
    sessionID: "c2",
    body: respJSON("resp_alpha_c2"),
    headers: { "content-type": "application/json" },
  })

  const cont = await request(live.hooks, {
    sessionID: "c2",
    body: { model: "free-rotate", previous_response_id: "resp_alpha_c2", input: respInput("continue") },
  })
  await assertContinuationBlocked(cont, { expectedID: "resp_alpha_c2", expectedInputText: "continue" })
  await feedSynthetic(live.hooks, cont, { sessionID: "c2" })

  // SSE 成功响应同样不建立任何可放行状态。
  const sse = await request(live.hooks, { sessionID: "c2-sse", body: { model: "free-rotate", input: respInput("hello") } })
  assert.ok(["alpha-free", "beta-free"].includes(sse.body.model), "a free model is picked")
  await respond(live.hooks, {
    sessionID: "c2-sse",
    body: respSSE("resp_alpha_c2b"),
    headers: { "content-type": "text/event-stream" },
  })
  const chained = await request(live.hooks, {
    sessionID: "c2-sse",
    body: { model: "free-rotate", previous_response_id: "resp_alpha_c2b", input: respInput("continue again") },
  })
  await assertContinuationBlocked(chained, { expectedID: "resp_alpha_c2b", expectedInputText: "continue again" })
  await feedSynthetic(live.hooks, chained, { sessionID: "c2-sse" })
  await live.dispose?.()
})

// ---- R1：全量 input 超窗必须跳过小窗口首选模型 ----
test("R1 续写/全量：input 超过小窗口时必须选大窗口模型", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, contextReserve: 100, prefer: ["small-free", "big-free"] },
    models: [
      model("small-free", { limit: { context: 5_000, output: 4_000 } }),
      model("big-free", { limit: { context: 200_000, output: 32_000 } }),
    ],
  })
  const live = await env.start()
  const result = await request(live.hooks, {
    sessionID: "r1",
    body: { model: "free-rotate", input: respInput(LONG_TEXT) },
  })
  assert.equal(result.body.model, "big-free", "Responses input tokens must count toward context filtering")
  await live.dispose?.()
})

// ---- R2：input_image 必须只进视觉模型 ----
test("R2 续写/全量：input_image 必须选视觉模型", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["text-only", "vision-free"] },
    models: [model("text-only"), model("vision-free", { capabilities: { input: ["text", "image"] } })],
  })
  const live = await env.start()
  const result = await request(live.hooks, {
    sessionID: "r2",
    body: {
      model: "free-rotate",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_image", image_url: "data:image/png;base64,x" }],
        },
      ],
    },
  })
  assert.equal(result.body.model, "vision-free", "Responses input_image must count toward vision filtering")
  await live.dispose?.()
})

// ---- R3（核心）：状态性续写在任何路径一律短路，绝不删 ID 发 delta ----
// 时序：turn1 全量由 alpha 成功；任何带 previous_response_id 的续写（无论
// alpha 冷却/换模型、sticky 被其他 kind 覆盖）都一律显式短路——插件无法确认
// 原始连接，历史不可重建。正确行为不是“删 ID 当全量发”，也不是凭响应体或
// sticky 猜测放行。
test("R3 核心：状态性续写一律短路，不得删除 previous_response_id 发送 delta", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()
  const sessionID = "r3-session"

  const first = await request(live.hooks, { sessionID, body: { model: "free-rotate", input: respInput("hello") } })
  assert.equal(first.body.model, "alpha-free", "precondition: turn 1 must be issued by alpha-free")
  await respond(live.hooks, { sessionID, body: respJSON("resp_blocked") })

  const continuation = { model: "free-rotate", previous_response_id: "resp_blocked", input: respInput("continue") }
  // turn2 续写：仍短路（无放行路径），合成 400，原请求体不变。
  const second = await request(live.hooks, { sessionID, body: continuation })
  await assertContinuationBlocked(second, { expectedInputText: "continue" })
  await feedSynthetic(live.hooks, second, { sessionID })

  // 让 alpha 真正冷却：一条新全量唯一在途时收到 429（归因成立、sticky 清除）。
  const burn = await request(live.hooks, { sessionID, body: { model: "free-rotate", input: respInput("burner") } })
  assert.equal(burn.body.model, "alpha-free", "precondition: fresh full request must route to alpha-free before 429")
  await respond(live.hooks, { sessionID, status: 429, body: "FreeUsageLimit", retryAfter: 60 })
  assert.equal(
    readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).has("alpha-free"),
    true,
    "precondition: alpha-free must be cooling after the 429",
  )
  const retried = await request(live.hooks, { sessionID, body: continuation })
  await assertContinuationBlocked(retried, { expectedInputText: "continue" })
  await feedSynthetic(live.hooks, retried, { sessionID })
  assert.equal(
    readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).has("beta-free"),
    false,
    "synthetic blocked response must not cool any model",
  )

  // 被阻塞不得污染路由：后续全量请求仍可正常选 beta。
  const fresh = await request(live.hooks, { sessionID, body: { model: "free-rotate", input: respInput("fresh full") } })
  assert.equal(fresh.body.model, "beta-free", "a full request after the block must still route normally")
  assert.equal(fresh.event.response, undefined, "a full request must not be blocked")
  await respond(live.hooks, { sessionID, body: respJSON("resp_beta_r3") })

  // sticky 覆盖回归：title 请求把 sticky 改到 beta 后，续写仍短路
  // （不因 sticky 对齐放行，也不因其他 kind 介入而改变结论）。
  const covered = await request(live.hooks, {
    sessionID,
    kind: "title",
    body: { model: "free-rotate", messages: [{ role: "user", content: "title prompt" }] },
  })
  assert.equal(covered.body.model, "beta-free", "precondition: title request overwrites sticky to beta-free")
  await respond(live.hooks, { sessionID, kind: "title" })

  const blockedByCover = await request(live.hooks, { sessionID, body: continuation })
  await assertContinuationBlocked(blockedByCover, { expectedInputText: "continue" })
  await feedSynthetic(live.hooks, blockedByCover, { sessionID })
  assert.equal(
    readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).has("beta-free"),
    false,
    "sticky-covered blocked continuation must not cool beta-free via its synthetic response",
  )
  await live.dispose?.()
})

// ---- R4：增量 input 本身超窗时不得选小窗口模型 ----
// 全量超窗仍计入过滤并选大窗口模型；任何带状态游标的续写（哪怕 delta 本身
// 超窗、哪怕 sticky 对齐、哪怕换会话）一律短路，不进入选模型。
test("R4 增量续写：全量超窗选大窗口，状态性 delta 一律短路", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, contextReserve: 100, prefer: ["small-free", "big-free"] },
    models: [
      model("small-free", { limit: { context: 5_000, output: 4_000 } }),
      model("big-free", { limit: { context: 200_000, output: 32_000 } }),
    ],
  })
  const live = await env.start()

  // (a) turn1 全量超窗 → big-free（token 过滤对全量 Responses 仍有效）。
  const first = await request(live.hooks, { sessionID: "r4", body: { model: "free-rotate", input: respInput(LONG_TEXT) } })
  assert.equal(first.body.model, "big-free", "precondition: oversized full input must be issued by big-free")
  await respond(live.hooks, { sessionID: "r4", body: respJSON("resp_blocked") })
  const cont = await request(live.hooks, {
    sessionID: "r4",
    body: { model: "free-rotate", previous_response_id: "resp_blocked", input: respInput(LONG_TEXT) },
  })
  await assertContinuationBlocked(cont, { expectedInputText: LONG_TEXT })
  await feedSynthetic(live.hooks, cont, { sessionID: "r4" })

  // (b) 换会话用小 delta 续写未知 id：仍短路（不因另一会话的粘性放行）。
  const unknown = await request(live.hooks, {
    sessionID: "r4-unknown",
    body: { model: "free-rotate", previous_response_id: "resp_never_seen", input: respInput("small delta") },
  })
  await assertContinuationBlocked(unknown, { expectedID: "resp_never_seen", expectedInputText: "small delta" })
  await feedSynthetic(live.hooks, unknown, { sessionID: "r4-unknown" })

  // (c) 只有 sticky 对齐：新会话先发全量（建立 sticky=small），再发带状态游标的
  // 续写。即使本轮恰好选到 sticky 模型，也必须阻塞——sticky 不能证明签发者，
  // 而且本设计根本不进选模型。
  const stickyOnly = await request(live.hooks, { sessionID: "r4-sticky", body: { model: "free-rotate", input: respInput("hi") } })
  assert.equal(stickyOnly.body.model, "small-free", "precondition: full request establishes sticky=small-free")
  await respond(live.hooks, { sessionID: "r4-sticky", body: respJSON("resp_other_session") })
  const forged = await request(live.hooks, {
    sessionID: "r4-sticky",
    body: { model: "free-rotate", previous_response_id: "resp_never_seen", input: respInput("small delta") },
  })
  await assertContinuationBlocked(forged, { expectedID: "resp_never_seen", expectedInputText: "small delta" })
  await feedSynthetic(live.hooks, forged, { sessionID: "r4-sticky" })
  await live.dispose?.()
})

// ---- R5：不得给 Responses 流式请求注入 Chat 专属 stream_options ----
test("R5 字段卫生：Responses 流式请求不得被注入 stream_options.include_usage", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free"] },
    models: [model("alpha-free")],
  })
  const live = await env.start()
  const result = await request(live.hooks, {
    sessionID: "r5",
    body: { model: "free-rotate", input: respInput("hello"), stream: true },
  })
  assert.equal(result.body.model, "alpha-free", "precondition: model must be rewritten")
  assert.equal(result.body.stream_options, undefined, "host Responses builder never emits include_usage; hook must not invent it")
  await live.dispose?.()
})

// ---- S1：重启后状态性续写仍一律短路 ----
// 本设计不依赖任何内存绑定：重启前后结论一致。重启前已成功全量、重启后发
// 同一 id 的续写仍短路；重启后全量请求仍可正常路由。
test("S1 重启：状态性续写重启前后均短路，全量请求不受影响", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  let live = await env.start()
  const sessionID = "restart-session"
  const first = await request(live.hooks, { sessionID, body: { model: "free-rotate", input: respInput("hello") } })
  assert.equal(first.body.model, "alpha-free", "precondition: turn 1 must be issued by alpha-free")
  await respond(live.hooks, { sessionID, body: respJSON("resp_blocked") })
  const beforeRestart = await request(live.hooks, {
    sessionID,
    body: { model: "free-rotate", previous_response_id: "resp_blocked", input: respInput("before restart") },
  })
  await assertContinuationBlocked(beforeRestart, { expectedInputText: "before restart" })
  await feedSynthetic(live.hooks, beforeRestart, { sessionID })
  await live.dispose?.()

  live = await env.start() // 模拟重启：内存状态全部丢失（本设计无状态可丢）
  const cont = await request(live.hooks, {
    sessionID,
    body: { model: "free-rotate", previous_response_id: "resp_blocked", input: respInput("continue after restart") },
  })
  await assertContinuationBlocked(cont, { expectedInputText: "continue after restart" })
  await feedSynthetic(live.hooks, cont, { sessionID })

  // 重启后全量请求仍可正常路由（被阻塞不影响后续 turn）。
  const fresh = await request(live.hooks, { sessionID, body: { model: "free-rotate", input: respInput("fresh full") } })
  assert.ok(fresh.body.model, ["alpha-free", "beta-free"].includes("alpha-free"), "a free model is picked")
  assert.equal(fresh.event.response, undefined)
  await respond(live.hooks, { sessionID, body: respJSON("resp_restarted") })
  const chained = await request(live.hooks, {
    sessionID,
    body: { model: "free-rotate", previous_response_id: "resp_restarted", input: respInput("continue") },
  })
  await assertContinuationBlocked(chained, { expectedID: "resp_restarted", expectedInputText: "continue" })
  await feedSynthetic(live.hooks, chained, { sessionID })
  await live.dispose?.()
})

// ---- S2：同 session 并发时合成响应不得误归因在途请求 ----
// 复审阻断点：合成 400 经宿主 http 包装仍流经 http.response；若不在入口排除，
// findPending 会把它匹配到同 session/kind 的在途 pending 并错误冷却/清除。
// 本测试按真实宿主时序喂入：全量在途存在时，状态性续写被阻塞，合成响应必须
// 被忽略，在途全量继续可归因；跨 session 的状态性请求同样短路且不污染。
test("S2 并发与跨session：合成阻塞响应不得误归因在途请求", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "vision-free"] },
    models: [model("alpha-free"), model("vision-free", { capabilities: { input: ["text", "image"] } })],
  })
  const live = await env.start()
  const sessionID = "concurrent-session"

  const first = await request(live.hooks, { sessionID, body: { model: "free-rotate", input: respInput("hello") } })
  assert.ok(["alpha-free", "beta-free"].includes(first.body.model), "a free model is picked")
  await respond(live.hooks, { sessionID, body: respJSON("resp_blocked") })

  // 在途：一条同会话全量（此后再并行喂合成响应也不得动它）。
  const inflight = await request(live.hooks, { sessionID, body: { model: "free-rotate", input: respInput("concurrent full") } })
  assert.equal(inflight.body.model, "alpha-free")
  assert.equal(inflight.event.response, undefined)

  // 同 session 状态性续写：短路，合成响应随后流经 http.response，必须被忽略。
  const cont = await request(live.hooks, {
    sessionID,
    body: { model: "free-rotate", previous_response_id: "resp_blocked", input: respInput("continue") },
  })
  await assertContinuationBlocked(cont, { expectedInputText: "continue" })
  await feedSynthetic(live.hooks, cont, { sessionID })

  // 跨 session 状态性请求：同样短路，合成响应也不得影响原 session 在途请求。
  const cross = await request(live.hooks, {
    sessionID: "other-session",
    body: { model: "free-rotate", previous_response_id: "resp_never_seen", input: respInput("unknown issuer") },
  })
  await assertContinuationBlocked(cross, { expectedID: "resp_never_seen", expectedInputText: "unknown issuer" })
  await feedSynthetic(live.hooks, cross, { sessionID: "other-session" })

  // 合成响应不得冷却任何模型，也不得消耗/清除在途 pending。
  assert.equal(
    readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).has("alpha-free"),
    false,
    "synthetic blocked response must not cool the concurrent in-flight model",
  )
  // 在途全量仍唯一可归因：真实失败冷却 alpha（pending 未被合成响应污染）。
  await respond(live.hooks, { sessionID, status: 429, body: "FreeUsageLimit", retryAfter: 60 })
  assert.equal(
    readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).has("alpha-free"),
    true,
    "in-flight full request must remain attributable after synthetic responses",
  )
  assert.equal(readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).has("vision-free"), false)
  await live.dispose?.()
})

// ---- S3：Responses 各形状的 vision 识别 ----
// message.content 的 input_image 之外，还要覆盖：裸 input_image part、
// input_file + image/* mime、未知附件（保守按视觉）。纯文本 Responses 不得误判。
test("S3 vision：Responses 各形状图片/附件都只进视觉模型，纯文本不误判", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["text-only", "vision-free"] },
    models: [model("text-only"), model("vision-free", { capabilities: { input: ["text", "image"] } })],
  })
  const live = await env.start()

  const shapes = {
    "message input_image": [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,x" }] }],
    "bare input_image part": [{ type: "input_image", image_url: "data:image/png;base64,x" }],
    "input_file image mime": [
      { type: "message", role: "user", content: [{ type: "input_file", mime_type: "image/png", file_data: "eA==" }] },
    ],
    "unknown attachment": [
      { type: "message", role: "user", content: [{ type: "input_file", filename: "upload.bin", file_data: "eA==" }] },
    ],
  }
  // 先跑纯文本（turn=0，偏好首席确定）：不得被当成需要视觉。
  const text = await request(live.hooks, {
    sessionID: "vision-text-only",
    body: { model: "free-rotate", input: respInput("plain text, no attachments") },
  })
  assert.equal(text.body.model, "text-only", "plain-text Responses must not be forced to a vision model")
  await respond(live.hooks, { sessionID: "vision-text-only" })

  for (const [name, input] of Object.entries(shapes)) {
    const sessionID = `vision-${name}`
    const result = await request(live.hooks, { sessionID, body: { model: "free-rotate", input } })
    assert.equal(result.body.model, "vision-free", `${name} must be treated as vision`)
    await respond(live.hooks, { sessionID })
  }

  await live.dispose?.()
})

// ---- S4：token 估算覆盖 Responses 各形状 ----
// estimateResponsesTokens 对 message / 裸 part / string input / function 调用
// 的参数都必须计入；图片按既有保守量级计入，不得绕过小窗口过滤。
test("S4 token：Responses 各形状的文本与图片都计入上下文过滤", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, contextReserve: 100, prefer: ["small-free", "big-free"] },
    models: [
      model("small-free", { limit: { context: 5_000, output: 4_000 } }),
      model("big-free", { limit: { context: 200_000, output: 32_000 } }),
    ],
  })
  const live = await env.start()

  const shapes = {
    "string input": LONG_TEXT,
    "bare text part": [{ type: "input_text", text: LONG_TEXT }],
    "function_call arguments": [{ type: "function_call", name: "run", call_id: "c1", arguments: LONG_TEXT }],
    "function_call_output": [{ type: "function_call_output", call_id: "c1", output: LONG_TEXT }],
  }
  for (const [name, input] of Object.entries(shapes)) {
    const sessionID = `tok-${name}`
    const result = await request(live.hooks, { sessionID, body: { model: "free-rotate", input } })
    assert.equal(result.body.model, "big-free", `${name} of ${LONG_TEXT.length} chars must exceed the small window`)
    await respond(live.hooks, { sessionID })
  }

  // 图片按 4000 token 保守计入：tiny-vision(3k) 装不下、big-text 无视觉能力，于是没有任何
  // fits；上游 v0.3 起走 overflow 交接，在视觉模型中选最宽者(tiny-vision)。若图片被误判为
  // 纯文本(need=0)，则 fits 路径会先选 prefer 首位的 big-text——断言 tiny-vision 可区分。
  const tinyEnv = isolate(t, {
    config: { explore: 0, contextReserve: 100, prefer: ["big-text", "tiny-vision"] },
    models: [
      model("tiny-vision", { limit: { context: 3_000, output: 1_000 }, capabilities: { input: ["text", "image"] } }),
      model("big-text", { limit: { context: 200_000, output: 32_000 } }),
    ],
  })
  const tinyLive = await tinyEnv.start()
  const img = await request(tinyLive.hooks, {
    sessionID: "tiny-img",
    body: {
      model: "free-rotate",
      input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,x" }] }],
    },
  })
  assert.equal(img.body.model, "tiny-vision", "Responses image overflow must hand off to widest vision model")
  await tinyLive.dispose?.()
  await live.dispose?.()
})

// ---- S5：任何先行响应都不得建立可放行状态 ----
// 本设计不建绑定：Chat 成功、Responses 无 id 成功、SSE 成功之后，状态性
// 续写仍一律短路（无“错误绑定”可言，因为根本没有绑定）。
test("S5 无绑定：Chat/无id/SSE 先行响应后状态性续写仍短路", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free", "beta-free"] },
    models: [model("alpha-free"), model("beta-free")],
  })
  const live = await env.start()

  // (a) Chat 全量 + chatcmpl id 成功后，用该 id 发 Responses 续写仍短路。
  const chat = await request(live.hooks, {
    sessionID: "errbind-chat",
    body: { model: "free-rotate", messages: [{ role: "user", content: "hi" }] },
  })
  assert.ok(chat.body.model, ["alpha-free", "beta-free"].includes("alpha-free"), "a free model is picked")
  await respond(live.hooks, { sessionID: "errbind-chat", body: JSON.stringify({ id: "chatcmpl-123", choices: [] }) })
  const forged = await request(live.hooks, {
    sessionID: "errbind-chat",
    body: { model: "free-rotate", previous_response_id: "chatcmpl-123", input: respInput("delta") },
  })
  await assertContinuationBlocked(forged, { expectedID: "chatcmpl-123", expectedInputText: "delta" })
  await feedSynthetic(live.hooks, forged, { sessionID: "errbind-chat" })

  // (b) Responses 成功但响应体无 id 后续写仍短路。
  const noid = await request(live.hooks, { sessionID: "errbind-noid", body: { model: "free-rotate", input: respInput("hello") } })
  assert.ok(noid.body.model, ["alpha-free", "beta-free"].includes("alpha-free"), "a free model is picked")
  await respond(live.hooks, { sessionID: "errbind-noid", body: "{}" })
  const unknownAfter = await request(live.hooks, {
    sessionID: "errbind-noid",
    body: { model: "free-rotate", previous_response_id: "resp_anything", input: respInput("delta") },
  })
  await assertContinuationBlocked(unknownAfter, { expectedID: "resp_anything", expectedInputText: "delta" })
  await feedSynthetic(live.hooks, unknownAfter, { sessionID: "errbind-noid" })
  await live.dispose?.()
})

// ---- S6：无候选时状态性请求同样短路且不泄漏原 ID ----
// 状态性门在选模型之前判定，与候选池无关：全冷却时也不得走 NO_MODEL 的
// leaving untouched 路径把带游标的增量原样发给虚拟模型/未知上游。
test("S6 无候选：状态性请求在无可用模型时仍短路，不泄漏原 ID", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free"] },
    models: [model("alpha-free")],
  })
  const live = await env.start()
  const sessionID = "no-candidate-session"

  const first = await request(live.hooks, { sessionID, body: { model: "free-rotate", input: respInput("hello") } })
  assert.ok(["alpha-free", "beta-free"].includes(first.body.model), "a free model is picked")
  await respond(live.hooks, { sessionID, body: respJSON("resp_blocked") })

  // 让唯一候选冷却：此后既无可选模型，状态性请求也必须短路。
  const burner = await request(live.hooks, { sessionID, body: { model: "free-rotate", input: respInput("burner") } })
  assert.equal(burner.body.model, "alpha-free")
  await respond(live.hooks, { sessionID, status: 429, body: "FreeUsageLimit", retryAfter: 60 })
  assert.equal(readCooldowns(path.join(env.stateDir, "free-rotate.cooldowns.json")).has("alpha-free"), true)

  const cont = await request(live.hooks, {
    sessionID,
    body: { model: "free-rotate", previous_response_id: "resp_blocked", input: respInput("continue") },
  })
  await assertContinuationBlocked(cont, { expectedInputText: "continue" })
  await feedSynthetic(live.hooks, cont, { sessionID })

  // conversation 游标同样短路（reasoning 上下文串亦属状态性）。
  const conv = await request(live.hooks, {
    sessionID,
    body: { model: "free-rotate", conversation: "conv_123", input: respInput("continue") },
  })
  assert.equal(conv.body.model, "free-rotate")
  assert.equal(conv.body.conversation, "conv_123", "blocked conversation cursor must stay intact")
  assert.ok(conv.event.response instanceof Response)
  assert.equal(conv.event.response.status, 400)

  // 全量请求在无候选时不被状态性门误伤：仍保持虚拟模型（不改写），失败来自
  // 通用的"无可用免费模型"明确错误，而不是续写门。
  const full = await request(live.hooks, { sessionID, body: { model: "free-rotate", input: respInput("fresh") } })
  assert.equal(full.body.model, "free-rotate", "full request with no candidate must fail closed as before")
  assert.equal(
    full.event.response?.headers?.get?.("x-free-rotate-blocked"),
    "no-free-model",
    "full request must not be stateful-blocked; its failure is the generic no-free-model error",
  )
  await live.dispose?.()
})

// ---- S7：持续未关闭的流式响应不得阻塞 http.response hook ----
// 复审阻断点：此前成功路径 await res.clone().text() 会等整条流结束并无界
// 缓冲。本设计不读响应体：hook 必须立即返回（流仍打开、未消费），且后续
// 同 session 请求与合成短路时序不受影响。用永不关闭的 ReadableStream 钉住。
test("S7 流式：未关闭长流下 response hook 立即返回且不消费流", async (t) => {
  const env = isolate(t, {
    config: { explore: 0, prefer: ["alpha-free"] },
    models: [model("alpha-free")],
  })
  const live = await env.start()
  const sessionID = "stream-session"

  const first = await request(live.hooks, { sessionID, body: { model: "free-rotate", input: respInput("hello") } })
  assert.ok(["alpha-free", "beta-free"].includes(first.body.model), "a free model is picked")

  let cancelled = false
  const neverEnding = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"response.created","response":{"id":"resp_stream_1"}}\n\n'))
      // 永不 close、永不继续产出：若 hook 读取响应体将会永久等待。
    },
    cancel() {
      cancelled = true
    },
  })
  const streamRes = new Response(neverEnding, { status: 200, headers: { "content-type": "text/event-stream" } })

  const raced = await Promise.race([
    (async () => {
      await live.hooks["http.response"]({ sessionID, kind: "primary", response: streamRes })
      return "returned"
    })(),
    new Promise((resolve) => setTimeout(() => resolve("timed-out"), 300)),
  ])
  assert.equal(raced, "returned", "response hook must not await an open stream body")
  assert.equal(cancelled, false, "response hook must not consume or cancel the upstream stream")

  // 流打开期间状态性续写仍立即短路（门与流状态无关），全量仍可路由。
  const cont = await request(live.hooks, {
    sessionID,
    body: { model: "free-rotate", previous_response_id: "resp_stream_1", input: respInput("continue") },
  })
  await assertContinuationBlocked(cont, { expectedID: "resp_stream_1", expectedInputText: "continue" })
  await feedSynthetic(live.hooks, cont, { sessionID })

  // 清理：关闭测试流（生产代码从未读取它）。
  try {
    await streamRes.body?.cancel()
  } catch {}
  await live.dispose?.()
})
