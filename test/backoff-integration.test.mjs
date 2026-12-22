import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import plugin from '../src/index.js'

// 文件级兜底：整个测试进程的 XDG 状态都指向临时目录，任何未隔离的写入都绝不触碰真实状态。
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-backoff-int-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-backoff-int-fileguard", "home")
fs.mkdirSync(process.env.HOME, { recursive: true })

// 内部重试（v0.5.0）在测试里默认走"网络错误回退"：桩抛错 → 插件把原响应原样交回，
// 行为与 v0.4.x 一致；同时杜绝任何真实网络请求。
globalThis.fetch = async () => { throw new TypeError("fetch failed") }

test('mock hook lifecycle: unavailable, concurrent responses, restart, retry and success reset', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rotate-hook-integration-'))
  const oldEnv = { HOME: process.env.HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
  const originalNow = Date.now
  let now = 1_800_000_000_000
  Date.now = () => now
  process.env.HOME = path.join(root, 'home')
  process.env.XDG_STATE_HOME = path.join(root, 'state')
  process.env.XDG_CONFIG_HOME = path.join(root, 'config')
  t.after(() => {
    Date.now = originalNow
    for (const [key, value] of Object.entries(oldEnv)) value === undefined ? delete process.env[key] : process.env[key] = value
    fs.rmSync(root, { recursive: true, force: true })
  })
  const project = path.join(root, 'project')
  fs.mkdirSync(path.join(project, '.opencode'), { recursive: true })
  // 本文件验证宿主重试路径下的不可用退避：显式关闭内部重试，保留 v0.4.x 的宿主重试语义。
  fs.writeFileSync(path.join(project, '.opencode', 'free-rotate.json'), JSON.stringify({ unavailableCooldownMs: 1000, retryDelayMs: 7, internalRetry: false }))
  const state = path.join(root, 'state', 'opencode', 'free-rotate', 'free-rotate.cooldowns.json')
  const model = id => ({ id, providerID: 'opencode', enabled: true, status: 'active', cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }], limit: { context: 100000, output: 1000 }, capabilities: { input: ['text'] } })
  // 池子可在阶段间收窄：需要验证“冷却到期后再试 alpha”时只留 alpha。
  let pool = [model('alpha'), model('beta')]
  async function start() {
    const hooks = {}
    const dispose = await plugin.setup({ location: { directory: project }, model: { list: async () => pool }, event: { subscribe: async function* () {} }, session: { hook: async (name, fn) => { hooks[name] = fn } } })
    return { hooks, dispose }
  }
  async function request(hooks, id, sessionID = 's') {
    const event = { requestID: id, sessionID, kind: 'primary', request: new Request('http://localhost/mock', { method: 'POST', body: JSON.stringify({ model: 'free-rotate', messages: [{ content: 'test' }] }) }) }
    await hooks['http.request'](event)
    return JSON.parse(await event.request.text()).model
  }
  async function response(hooks, id, status, sessionID = 's') {
    await hooks['http.response']({ requestID: id, sessionID, kind: 'primary', response: new Response(status === 400 ? 'Model is unavailable.' : 'ok', { status }) })
  }
  async function retry(hooks, id, sessionID = 's') {
    const event = { requestID: id, sessionID, kind: 'primary', attempt: 1, model: { providerID: 'opencode', id: 'free-rotate' }, error: { status: 400, message: 'Model is unavailable.' } }
    await hooks.retry(event)
    assert.deepEqual(event.decision, { retry: true, delay: 7 })
  }
  const history = () => JSON.parse(fs.readFileSync(state)).unavailableHistory
  let live = await start()
  assert.equal(await request(live.hooks, 'old'), 'alpha')
  assert.equal(await request(live.hooks, 'parallel'), 'alpha')
  now++
  assert.equal(await request(live.hooks, 'fail'), 'alpha')
  now++
  await response(live.hooks, 'fail', 400)
  assert.equal(history().alpha.count, 1)
  assert.equal(history().alpha.until, now + 1000)
  await retry(live.hooks, 'fail')
  await response(live.hooks, 'parallel', 400)
  assert.equal(history().alpha.count, 1, 'concurrent failures coalesce')
  assert.equal(history().alpha.until, now + 1000, 'concurrent failure does not extend cooldown')
  await retry(live.hooks, 'parallel')
  assert.equal(await request(live.hooks, 'retry'), 'beta')
  now++
  await response(live.hooks, 'old', 200)
  assert.equal(history().alpha.count, 1, 'older concurrent success cannot reset newer failure')
  await response(live.hooks, 'retry', 200)
  live.dispose()
  live = await start()
  assert.equal(await request(live.hooks, 'restart', 'other'), 'beta', 'cooldown survives restart')
  await response(live.hooks, 'restart', 200, 'other')
  now += 1001
  pool = [model('alpha')] // 冷却已到期：只留 alpha，验证它会被再试
  live.dispose() // 目录在实例内缓存，收窄池子后需重启实例
  live = await start()
  assert.equal(await request(live.hooks, 'fail2', 'new'), 'alpha')
  await response(live.hooks, 'fail2', 400, 'new')
  assert.equal(history().alpha.count, 2)
  assert.equal(history().alpha.until, now + 2000)
  await retry(live.hooks, 'fail2', 'new')
  live.dispose()
  now += 2001
  live = await start()
  assert.equal(await request(live.hooks, 'success', 'success'), 'alpha')
  now++
  await response(live.hooks, 'success', 200, 'success')
  assert.equal(history().alpha, undefined)
  now++
  assert.equal(await request(live.hooks, 'fail3', 'last'), 'alpha')
  await response(live.hooks, 'fail3', 400, 'last')
  assert.equal(history().alpha.count, 1)
  assert.equal(history().alpha.until, now + 1000)
  live.dispose()
})
