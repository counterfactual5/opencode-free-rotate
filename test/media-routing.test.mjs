import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// 文件级兜底：整个测试进程的 XDG 状态都指向临时目录，任何未隔离的写入都绝不触碰真实状态。
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-media-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-media-fileguard", "home")
fs.mkdirSync(process.env.HOME, { recursive: true })
// 内部重试在测试里默认走"网络错误回退"；需要观察重发请求体的用例按需换成可编程的桩。
globalThis.fetch = async () => {
  throw new TypeError("fetch failed")
}

const pluginPath = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js")).href
const { default: plugin, estimateTokens, writeCooldown } = await import(pluginPath)

const model = (id, { input = ["text"], context = 200_000 } = {}) => ({
  id,
  providerID: "opencode",
  enabled: true,
  status: "active",
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  limit: { context, output: 32_000 },
  capabilities: { input },
})
const POOL = [model("a-free"), model("b-free", { input: ["text", "image", "pdf"] }), model("c-free", { input: ["text", "image"] }), model("m-free", { input: ["text", "audio", "video"] })]

// 一个最小的真实 PDF（页树 /Count 可解析），以及只有随机字节的 PDF 载荷（解析不出页数）。
const pdfWithPages = (pages, filler = 0) => {
  const body = `%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count ${pages}>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`
  return "data:application/pdf;base64," + Buffer.from(body + "\n%".repeat(filler)).toString("base64")
}
const pdfOpaque = (bytes) => "data:application/pdf;base64," + Buffer.from(Array.from({ length: bytes }, (_, i) => (i * 7) % 251)).toString("base64")
const PDF_MARK = pdfWithPages(1).slice(0, 40) // 日志里绝不该出现载荷片段

function isolate(t, { config = {}, models = POOL, cooldowns = {}, cooldownMs = 60_000 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-media-"))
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
  fs.writeFileSync(path.join(project, ".opencode", "free-rotate.json"), JSON.stringify({ prefer: ["a-free", "b-free", "c-free", "m-free"], retryDelayMs: 7, ...config }))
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
  const stateDir = path.join(stateHome, "opencode", "free-rotate")
  const cooldownFile = path.join(stateDir, "free-rotate.cooldowns.json")
  const logFile = path.join(stateDir, "free-rotate.log")
  const start = async () => {
    fs.mkdirSync(stateDir, { recursive: true })
    const now = Date.now()
    for (const [id, reason] of Object.entries(cooldowns)) writeCooldown(cooldownFile, id, now + cooldownMs, reason, now)
    const dispose = await plugin.setup(ctx)
    return { hooks, dispose }
  }
  return { root, project, stateDir, cooldownFile, logFile, hooks, start }
}

const chat = (...parts) => ({ model: "free-rotate", messages: [{ role: "user", content: [{ type: "text", text: "hi" }, ...parts] }] })
const pdfPart = (data = pdfWithPages(1), filename = "report.pdf") => ({ type: "file", file: { filename, file_data: data } })
const imagePart = () => ({ type: "image_url", image_url: { url: "data:image/png;base64," + "x".repeat(200) } })
const audioPart = (chars = 400) => ({ type: "input_audio", input_audio: { data: "A".repeat(chars), format: "wav" } })
const videoPart = (chars = 400) => ({ type: "input_video", video: { url: "data:video/mp4;base64," + "A".repeat(chars) } })

async function request(hooks, { sessionID = "s1", kind = "primary", body } = {}) {
  const event = { request: new Request("http://localhost/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? chat()) }), sessionID, kind }
  await hooks["http.request"](event)
  return event
}
const bodyOf = async (event) => JSON.parse(await event.request.text())
async function respond(hooks, event, { status, body = "err", headers } = {}) {
  const ev = { sessionID: event.sessionID, kind: event.kind, request: event.request, response: new Response(body, { status, headers }) }
  await hooks["http.response"](ev)
  return ev
}
const logText = (env) => fs.readFileSync(env.logFile, "utf8")
const textOf = (body) => JSON.stringify(body)

test("带 PDF 的请求优先路由到声明了 pdf 输入的模型，而不是环首", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "pdf", body: chat(pdfPart()) })
  assert.equal((await bodyOf(first)).model, "b-free", "the pdf-capable model is chosen over the ring head")
  assert.match(logText(env), /REQ kind=primary media=pdf need=\d+ -> b-free/)
  const plain = await request(live.hooks, { sessionID: "txt" })
  assert.equal((await bodyOf(plain)).model, "b-free", "a text request follows the ring (turn 1 lands on the second model, not the capability pool)")
  await live.dispose?.()
})

test("Responses 形状的 input_file PDF 同样优先 pdf 模型，且部件原样保留", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }, { type: "input_file", filename: "report.pdf", file_data: pdfWithPages(1) }] }]
  const event = await request(live.hooks, { sessionID: "resp-pdf", body: { model: "free-rotate", input } })
  const body = await bodyOf(event)
  assert.equal(body.model, "b-free")
  assert.equal(body.input[0].content[1].type, "input_file", "the attachment is passed through untouched for a capable model")
  await live.dispose?.()
})

test("没有 pdf 模型可用时降级：附件替换成可执行的说明，发给普通模型，日志只记类型和文件名", async (t) => {
  const env = isolate(t, { cooldowns: { "b-free": "rate-limit" } })
  const live = await env.start()
  const event = await request(live.hooks, { sessionID: "deg", body: chat(pdfPart()) })
  const body = await bodyOf(event)
  assert.equal(body.model, "a-free", "degrades to the ring head when no model declares pdf")
  const parts = body.messages[0].content
  assert.equal(parts.some((p) => p.type === "file"), false, "the pdf part is gone")
  const note = parts.find((p) => p.type === "text" && p.text.startsWith("NOTE:"))
  assert.ok(note, "an explanatory note replaces the attachment")
  assert.match(note.text, /"report\.pdf"/)
  assert.match(note.text, /does not accept pdf input/)
  assert.match(note.text, /read tool or a shell command/, "the note tells the agent how to get the content")
  const log = logText(env)
  assert.match(log, /MEDIA_DEGRADE types=pdf to=a-free files=pdf:report\.pdf/)
  assert.ok(!log.includes(PDF_MARK), "attachment payload never reaches the log")
  await live.dispose?.()
})

test("图片 + PDF：只在同时支持两者的模型里选；只剩视觉模型时保留图片、降级 PDF", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const both = await request(live.hooks, { sessionID: "both", body: chat(imagePart(), pdfPart()) })
  assert.equal((await bodyOf(both)).model, "b-free", "the only vision+pdf model is chosen")
  await live.dispose?.()

  const env2 = isolate(t, { cooldowns: { "b-free": "rate-limit" } })
  const live2 = await env2.start()
  const visionOnly = await request(live2.hooks, { sessionID: "vo", body: chat(imagePart(), pdfPart()) })
  const body = await bodyOf(visionOnly)
  assert.equal(body.model, "c-free", "a vision model takes it once the pdf model is out")
  const parts = body.messages[0].content
  assert.ok(parts.some((p) => p.type === "image_url"), "the image is kept (hard gate, never degraded)")
  assert.ok(parts.some((p) => p.type === "text" && /does not accept pdf input/.test(p.text)), "only the pdf is degraded")
  await live2.dispose?.()
})

test("图片硬闸门不变：没有视觉模型时明确失败，绝不降级图片", async (t) => {
  const env = isolate(t, { models: [model("a-free"), model("p-free", { input: ["text", "pdf"] })] })
  const live = await env.start()
  const event = await request(live.hooks, { sessionID: "img", body: chat(imagePart()) })
  const body = await bodyOf(event)
  assert.equal(body.model, "free-rotate", "no model is written when nothing can take the image")
  const payload = await event.response.json()
  assert.equal(payload.error.code, "free_rotate_no_free_model")
  await live.dispose?.()
})

test("音频/视频优先声明了对应输入的模型；没有时同样降级为说明", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const audio = await request(live.hooks, { sessionID: "au", body: chat(audioPart()) })
  assert.equal((await bodyOf(audio)).model, "m-free")
  const video = await request(live.hooks, { sessionID: "vi", body: chat(videoPart()) })
  assert.equal((await bodyOf(video)).model, "m-free")
  await live.dispose?.()

  const env2 = isolate(t, { models: [model("a-free"), model("b-free", { input: ["text", "image", "pdf"] })] })
  const live2 = await env2.start()
  const degraded = await request(live2.hooks, { sessionID: "au2", body: chat(audioPart()) })
  const parts = (await bodyOf(degraded)).messages[0].content
  assert.ok(parts.some((p) => p.type === "text" && /does not accept audio input/.test(p.text)))
  assert.equal(parts.some((p) => p.type === "input_audio"), false)
  await live2.dispose?.()
})

test("估算器：PDF 按页数（/Count），解析不出按字节；音频/视频按字节并保留下限", async () => {
  const pdf = (data) => [{ role: "user", content: [{ type: "file", file: { filename: "r.pdf", file_data: data } }] }]
  const fifty = estimateTokens(pdf(pdfWithPages(50)))
  assert.ok(fifty >= 50 * 2500 && fifty < 51 * 2500, `50 pages ≈ 125000 tokens (got ${fifty})`)
  assert.ok(fifty > 5500, "a 50-page pdf estimates far above a single image")
  // 解析不出页数：~20KB/页 → 100KB ≈ 5 页 → 12500 token，仍高于图片常数。
  const opaque = estimateTokens(pdf(pdfOpaque(100_000)))
  assert.ok(opaque >= 5 * 2500 && opaque < 6 * 2500, `opaque 100KB ≈ 5 pages (got ${opaque})`)
  const audio = (chars) => estimateTokens([{ role: "user", content: [audioPart(chars)] }])
  assert.equal(audio(400), 4000, "tiny audio keeps the floor")
  assert.ok(Math.abs(audio(4_000_000) - Math.round((4_000_000 * 0.75) / 512)) <= 1, "audio ≈ bytes/512")
  const video = (chars) => estimateTokens([{ role: "user", content: [videoPart(chars)] }])
  assert.equal(video(12_000_000), 4000, "a 9MB video (~3000 tokens) stays at the floor")
  assert.ok(Math.abs(video(24_000_000) - Math.round((24_000_023 * 0.75) / 3000)) <= 1, "video ≈ bytes/3000 once above the floor")
})

test("估算参与窗口过滤：大 PDF 绕开窗口太小的 pdf 模型，小 PDF 仍可用", async (t) => {
  const env = isolate(t, {
    models: [model("small-free", { input: ["text", "pdf"], context: 100_000 }), model("big-free", { input: ["text", "pdf"], context: 1_000_000 })],
    config: { prefer: ["small-free", "big-free"] },
  })
  const live = await env.start()
  const big = await request(live.hooks, { sessionID: "big", body: chat(pdfPart(pdfWithPages(50))) })
  assert.equal((await bodyOf(big)).model, "big-free", "125k tokens + reserve does not fit a 100k window")
  await live.dispose?.()
  // 新实例：turn 0 落在环首 small-free，证明小 PDF 装得进小窗口。
  const env2 = isolate(t, {
    models: [model("small-free", { input: ["text", "pdf"], context: 100_000 }), model("big-free", { input: ["text", "pdf"], context: 1_000_000 })],
    config: { prefer: ["small-free", "big-free"] },
  })
  const live2 = await env2.start()
  const small = await request(live2.hooks, { sessionID: "small", body: chat(pdfPart(pdfWithPages(1))) })
  assert.equal((await bodyOf(small)).model, "small-free", "a one-page pdf fits the small window")
  await live2.dispose?.()
})

test("溢出分支：装不下时优先声明了所需媒体且窗口最大的模型", async (t) => {
  const env = isolate(t, {
    config: { contextReserve: 100 },
    models: [
      model("wide-text", { context: 400_000 }),
      model("wide-pdf", { input: ["text", "pdf"], context: 300_000 }),
      model("narrow-pdf", { input: ["text", "pdf"], context: 100_000 }),
    ],
  })
  const live = await env.start()
  // ~500k token：任何窗口都装不下 → 溢出分支。
  const event = await request(live.hooks, { sessionID: "ov", body: chat({ type: "text", text: "x".repeat(2_000_000) }, pdfPart()) })
  const body = await bodyOf(event)
  assert.equal(body.model, "wide-pdf", "capability first, then the widest window among capable models")
  assert.match(logText(env), /OVERFLOW need=\d+ -> wide-pdf/)
  await live.dispose?.()
})

test("轮询只在能力匹配的池子里转：连续新会话的 PDF 请求都落在 pdf 模型上", async (t) => {
  const env = isolate(t)
  const live = await env.start()
  const picks = []
  for (const id of ["r1", "r2", "r3"]) {
    const event = await request(live.hooks, { sessionID: id, body: chat(pdfPart()) })
    picks.push((await bodyOf(event)).model)
    await respond(live.hooks, event, { status: 200 })
  }
  assert.deepEqual(picks, ["b-free", "b-free", "b-free"], "turns never leak into non-capable models while a capable one exists")
  await live.dispose?.()
})

test("内部重试保持降级语义：换到的模型也不支持 PDF 时，重发的请求体同样带说明、不带附件", async (t) => {
  const env = isolate(t, { cooldowns: { "b-free": "rate-limit" }, models: [model("a-free"), model("b-free", { input: ["text", "pdf"] }), model("c-free")] })
  const live = await env.start()
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body))
    return new Response("ok-from-c", { status: 200 })
  }
  const first = await request(live.hooks, { sessionID: "ir", body: chat(pdfPart()) })
  const ev = await respond(live.hooks, first, { status: 429, body: "Free usage limit reached" })
  assert.equal(await ev.response.text(), "ok-from-c")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].model, "c-free")
  assert.equal(JSON.stringify(calls[0]).includes("file_data"), false, "the re-issue carries no attachment payload")
  assert.match(calls[0].messages[0].content[1].text, /does not accept pdf input/)
  assert.equal((logText(env).match(/MEDIA_DEGRADE/g) ?? []).length, 2, "degradation is applied on both the original and the re-issued request")
  await live.dispose?.()
})

test("内部重试换到支持 PDF 的模型时，重发的请求体保留附件", async (t) => {
  // b 的冷却只有 80ms：首个请求时仍在冷却（降级到 a），内部重试时已到期。
  const env = isolate(t, { models: [model("a-free"), model("b-free", { input: ["text", "pdf"] })], cooldowns: { "b-free": "rate-limit" }, cooldownMs: 80 })
  const live = await env.start()
  const first = await request(live.hooks, { sessionID: "cap", body: chat(pdfPart()) })
  assert.equal((await bodyOf(first)).model, "a-free", "degraded first because the pdf model is cooling")
  await new Promise((r) => setTimeout(r, 120))
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body))
    return new Response("ok-from-b", { status: 200 })
  }
  const ev = await respond(live.hooks, first, { status: 429, body: "Free usage limit reached" })
  assert.equal(await ev.response.text(), "ok-from-b")
  assert.equal(calls[0].model, "b-free")
  assert.equal(calls[0].messages[0].content[1].file.filename, "report.pdf", "the attachment is passed through to the capable model")
  await live.dispose?.()
})
