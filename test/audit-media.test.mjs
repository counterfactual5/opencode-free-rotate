import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-auditmedia-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-auditmedia-fileguard", "home")
fs.mkdirSync(process.env.HOME, { recursive: true })
globalThis.fetch = async () => {
  throw new TypeError("fetch failed")
}

const pluginPath = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js")).href
const { default: plugin, estimateTokens, estimateResponsesTokens } = await import(pluginPath)

const model = (id, { input = ["text"], context = 200_000 } = {}) => ({
  id,
  providerID: "opencode",
  enabled: true,
  status: "active",
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  limit: { context, output: 32_000 },
  capabilities: { input },
})
const b64 = (s) => "data:application/pdf;base64," + Buffer.from(s).toString("base64")
// 可控的 PDF 文本：页树 /Count、书签 /Count、未压缩页对象数量都可以单独构造。
const pdfText = ({ pages = 1, outlines = 0, leafObjects = 0, treeCount = true } = {}) => {
  let out = "%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R/Outlines 9 0 R>>endobj\n"
  out += treeCount ? `2 0 obj<</Type/Pages/Kids[3 0 R]/Count ${pages}>>endobj\n` : "2 0 obj<</Type/Pages/Kids[3 0 R]>>endobj\n"
  for (let i = 0; i < Math.max(1, leafObjects); i++) out += `${3 + i} 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n`
  out += `9 0 obj<</Type/Outlines/Count ${outlines}>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`
  return out
}
const pdfPart = (data, filename = "r.pdf") => ({ type: "file", file: { filename, file_data: data } })
const chat = (...parts) => ({ model: "free-rotate", messages: [{ role: "user", content: [{ type: "text", text: "hi" }, ...parts] }] })

function isolate(t, { config = {}, models } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-auditmedia-"))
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
  fs.writeFileSync(path.join(project, ".opencode", "free-rotate.json"), JSON.stringify({ prefer: (models ?? []).map((m) => m.id), retryDelayMs: 7, ...config }))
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
    model: { list: async () => models, transform: undefined },
    event: { subscribe: async function* () {} },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn
      },
    },
  }
  const stateDir = path.join(stateHome, "opencode", "free-rotate")
  const logFile = path.join(stateDir, "free-rotate.log")
  const start = async () => {
    const dispose = await plugin.setup(ctx)
    return { hooks, dispose }
  }
  return { root, project, stateDir, logFile, hooks, ctx, start }
}
async function request(hooks, { sessionID = "s1", kind = "primary", body } = {}) {
  const event = { request: new Request("http://localhost/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? chat()) }), sessionID, kind }
  await hooks["http.request"](event)
  return event
}
const picked = async (event) => JSON.parse(await event.request.text()).model
const bodyOf = async (event) => JSON.parse(await event.request.text())
const logText = (env) => fs.readFileSync(env.logFile, "utf8")

test("M1：宿主在 transform() 内立即执行注册回调也不会读到位初始化的 catalog", async (t) => {
  const env = isolate(t, { models: [model("a-free", { context: 123_456 })] })
  let captured = null
  env.ctx.model.transform = async (cb) => {
    cb  // 立即执行：此时 catalog 必须已声明
    captured = cb
    cb(makeEditor())
  }
  const makeEditor = () => {
    const draft = {}
    return {
      provider: { get: (id) => (id === "opencode" ? {} : undefined) },
      get: () => undefined,
      update: (pid, mid, fn) => {
        draft[mid] = {}
        fn(draft[mid])
      },
      draft,
    }
  }
  const live = await env.start()
  assert.ok(captured, "callback ran")
  const log = logText(env)
  assert.ok(!/REGISTER_ERROR/.test(log), `no registration error even when the callback runs eagerly: ${log}`)
  assert.match(log, /REGISTER_OK free-rotate/)
  await live.dispose?.()
})

test("M1：宿主延迟执行回调时，日志如实记录待执行，而不是误报成功", async (t) => {
  const env = isolate(t, { models: [model("a-free")] })
  let stored = null
  env.ctx.model.transform = async (cb) => {
    stored = cb
  }
  const live = await env.start()
  assert.match(logText(env), /REGISTER_PENDING free-rotate/)
  live.dispose?.()
})

test("冷启动：宿主在目录构建时才应用回调，插件主动触发一次构建让别名尽早注册", async (t) => {
  const env = isolate(t, { models: [model("a-free", { context: 123_456 })] })
  // 模拟宿主：transform 只登记回调，model.list() 构建目录时才应用。
  const pending = []
  let listCalls = 0
  env.ctx.model.transform = async (cb) => {
    pending.push(cb)
  }
  env.ctx.model.list = async () => {
    listCalls++
    for (const cb of pending.splice(0)) {
      cb({
        provider: { get: (id) => (id === "opencode" ? {} : undefined) },
        get: () => undefined,
        update: (pid, mid, fn) => fn({}),
      })
    }
    return [model("a-free", { context: 123_456 })]
  }
  const live = await env.start()
  assert.ok(listCalls >= 1, "setup triggers an early catalog build")
  assert.match(logText(env), /REGISTER_OK free-rotate; alias\(es\) created by an early catalog build/)
  await live.dispose?.()
})

test("M3：PDF 页数只认页树 /Count，不把书签 /Count 当页数；无 /Count 时按未压缩页对象数", () => {
  const withOutlines = estimateTokens([{ role: "user", content: [pdfPart(b64(pdfText({ pages: 3, outlines: 40 })), "toc.pdf")] }])
  assert.ok(withOutlines >= 3 * 2500 && withOutlines < 4 * 2500, `3 pages with a 40-entry outline must not estimate as 40 pages (got ${withOutlines})`)
  const leaves = estimateTokens([{ role: "user", content: [pdfPart(b64(pdfText({ leafObjects: 6, treeCount: false })), "leaf.pdf")] }])
  assert.ok(leaves >= 6 * 2500 && leaves < 7 * 2500, `six uncompressed page objects (got ${leaves})`)
})

test("M4：Responses 形状的文本附件按解码后的字节估算，不再当 0", () => {
  const text = "x".repeat(4000)
  const n = estimateResponsesTokens([{ type: "input_file", filename: "notes.txt", file_data: "data:text/plain;base64," + Buffer.from(text).toString("base64") }])
  assert.ok(n >= 900 && n <= 1100, `4000-byte text attachment ≈ 1000 tokens (got ${n})`)
})

test("M5：通用二进制 MIME + .pdf 文件名按 PDF 路由，而不是走视觉闸门", async (t) => {
  const env = isolate(t, { models: [model("a-free"), model("p-free", { input: ["text", "pdf"] })] })
  const live = await env.start()
  const event = await request(live.hooks, { sessionID: "octet", body: chat({ type: "file", file: { filename: "report.pdf", file_data: "data:application/octet-stream;base64," + Buffer.from(pdfText({ pages: 1 })).toString("base64") } }) })
  assert.equal(await picked(event), "p-free", "an octet-stream PDF is capability-routed, not treated as an unknown binary")
  assert.match(logText(env), /media=pdf /)
  await live.dispose?.()
})

test("M6：没有支持附件的模型时，窗口过滤按降级后的尺寸算，不再误走溢出交接", async (t) => {
  // 50 页 PDF ≈ 125k token；两个文本模型窗口只有 60k。降级后请求只剩文本，应正常路由。
  const env = isolate(t, { models: [model("a-free", { context: 60_000 }), model("b-free", { context: 60_000 })] })
  const live = await env.start()
  const event = await request(live.hooks, { sessionID: "deg-win", body: chat(pdfPart(b64(pdfText({ pages: 50 })), "big.pdf")) })
  const body = await bodyOf(event)
  assert.equal(body.model, "a-free", "the degraded request is routed normally")
  assert.ok(body.messages[0].content.some((p) => p.type === "text" && /does not accept pdf input/.test(p.text)), "the pdf is replaced by the note")
  assert.ok(!/OVERFLOW/.test(logText(env)), "no overflow hand-off for a request that fits once degraded")
  await live.dispose?.()
})

test("M7：未知二进制在日志标签里显示为 document，不再与纯文本混淆", async (t) => {
  const env = isolate(t, { models: [model("a-free"), model("v-free", { input: ["text", "image"] })] })
  const live = await env.start()
  await request(live.hooks, { sessionID: "doc", body: chat({ type: "file", mime: "application/octet-stream", data: "eA==" }) })
  assert.match(logText(env), /media=document /)
  await live.dispose?.()
})

test("M8：file.data 形式的 PDF 载荷同样按页数估算", () => {
  const n = estimateTokens([{ role: "user", content: [pdfPart(b64(pdfText({ pages: 30 })), "d.pdf")] }])
  const viaData = estimateTokens([{ role: "user", content: [{ type: "file", file: { filename: "d.pdf", data: b64(pdfText({ pages: 30 })) } }] }])
  assert.ok(viaData >= 30 * 2500, `data payload is sized by pages too (got ${viaData}, file_data ${n})`)
})

test("M9：URL 形式的文件名不会被查询串污染", async (t) => {
  const env = isolate(t, { models: [model("a-free"), model("p-free", { input: ["text", "pdf"] })] })
  // p-free 冷却 → 降级，说明里的文件名应来自干净的 URL 段。
  fs.mkdirSync(env.stateDir, { recursive: true })
  fs.writeFileSync(path.join(env.stateDir, "free-rotate.cooldowns.json"), JSON.stringify({ version: 1, cooldowns: { "p-free": { until: Date.now() + 60_000, reason: "rate-limit" } }, unavailableHistory: {} }))
  const live = await env.start()
  const event = await request(live.hooks, { sessionID: "url", body: chat({ type: "file", file: { file_id: "https://files.example.com/reports/r.pdf?sig=abc/def", file_data: b64(pdfText({ pages: 1 })) } }) })
  const body = await bodyOf(event)
  const note = body.messages[0].content.find((p) => p.type === "text" && p.text.startsWith("NOTE:"))
  assert.ok(note, "degraded with a note")
  assert.match(note.text, /"r\.pdf"/, `file name comes from the clean path segment (got: ${note.text.slice(0, 60)})`)
  await live.dispose?.()
})

test("M11：contextReserve 配成字符串时回退默认值，不会让所有请求都装不下", async (t) => {
  // 窗口 50k：正确实现 1 + 32000 装得下；若字符串拼接成 "132000"，会被当成装不下而走溢出交接。
  const env = isolate(t, { models: [model("a-free", { context: 50_000 })], config: { contextReserve: "32000" } })
  const live = await env.start()
  const event = await request(live.hooks, { sessionID: "reserve" })
  assert.equal(await picked(event), "a-free", "routes normally instead of treating every request as overflowing")
  assert.ok(!/OVERFLOW/.test(logText(env)), "no overflow hand-off for a request that fits")
  await live.dispose?.()
})

test("M12：Responses 的 reasoning 摘要数组与 encrypted_content 计入上下文", () => {
  const withSummary = estimateResponsesTokens([{ type: "reasoning", summary: [{ type: "summary_text", text: "y".repeat(4000) }] }])
  const encrypted = estimateResponsesTokens([{ type: "reasoning", encrypted_content: "z".repeat(4000) }])
  assert.ok(withSummary > 500 && encrypted > 500, `reasoning history is counted (summary ${withSummary}, encrypted ${encrypted})`)
})
