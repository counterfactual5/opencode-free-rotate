#!/usr/bin/env node
// 日志上限回归：日志超过 1MB 时截断保留最近一半，最新一行保留，
// 权限保持 0600；低于上限时不截断。全部使用临时 HOME/XDG 目录，不联网。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import plugin from "../src/index.js"

// 文件级兜底：整个测试进程的 XDG 状态都指向临时目录，任何未隔离的写入都绝不触碰真实状态。
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-logcap-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-logcap-fileguard", "home")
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

const RR_FILE = "free-rotate.round-robin.json"

function isolate(t, { models = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "free-rotate-logcap-"))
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
    return { hooks, dispose }
  }
  const stateDir = path.join(stateHome, "opencode", "free-rotate")
  return { project, configHome, stateDir, start }
}

async function request(hooks, { sessionID, model = "x-free" } = {}) {
  const event = {
    request: new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "free-rotate", messages: [{ role: "user", content: "hello" }] }),
    }),
    sessionID,
    kind: "primary",
  }
  await hooks["http.request"](event)
  return JSON.parse(await event.request.text()).model
}

test("日志上限：超过 1MB 截断保留最近一半，最新请求的行保留", async (t) => {
  const env = isolate(t, { models: [model("x-free")] })
  const live = await env.start()
  const logFile = path.join(env.stateDir, "free-rotate.log")

  // 伪造约 1.3MB 的历史日志（模拟长期累积），确保超过 1MB 上限。
  fs.writeFileSync(logFile, ("old line ".repeat(12) + "\n").repeat(12_000))

  // 一次会写日志的请求，触发上限检查与截断。
  const chosen = await request(live.hooks, { sessionID: "cap", model: "x-free" })
  assert.equal(chosen, "x-free")

  const size = fs.statSync(logFile).size
  assert.ok(size <= 1024 * 1024, `log must be capped to ~1MB, got ${size} bytes`)
  const content = fs.readFileSync(logFile, "utf8")
  assert.ok(content.includes(chosen), "the newest line survives the trim")

  // 权限保持 0600。
  assert.equal(fs.statSync(logFile).mode & 0o777, 0o600)

  await live.dispose?.()
})

test("日志上限：低于 1MB 时不截断", async (t) => {
  const env = isolate(t, { models: [model("y-free")] })
  const live = await env.start()
  const logFile = path.join(env.stateDir, "free-rotate.log")
  await request(live.hooks, { sessionID: "small", model: "y-free" })
  const size = fs.statSync(logFile).size
  assert.ok(size > 0 && size < 1024 * 1024, "a small log must be left untouched")
  await live.dispose?.()
})
