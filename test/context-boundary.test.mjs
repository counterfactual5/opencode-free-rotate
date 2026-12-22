import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import plugin, { countTokens, estimateTokens } from '../src/index.js'

// 文件级兜底：整个测试进程的 XDG 状态都指向临时目录，任何未隔离的写入都绝不触碰真实状态。
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
  const dir = path.join(os.tmpdir(), "free-rotate-context-boundary-fileguard", key.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  process.env[key] = dir
}
process.env.HOME = path.join(os.tmpdir(), "free-rotate-context-boundary-fileguard", "home")
fs.mkdirSync(process.env.HOME, { recursive: true })

// 内部重试（v0.5.0）在测试里默认走"网络错误回退"：桩抛错 → 插件把原响应原样交回，
// 行为与 v0.4.x 一致；同时杜绝任何真实网络请求。
globalThis.fetch = async () => { throw new TypeError("fetch failed") }

test('estimates structured calls and results once, including nested arguments', () => {
  const calls = [{ id: 'call_1', type: 'function', function: { name: 'execute', arguments: JSON.stringify({ command: 'x'.repeat(4000) }) } }]
  assert.equal(estimateTokens([{ role: 'assistant', content: null, tool_calls: calls }]), countTokens(JSON.stringify(calls)))
  const result = { type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'y'.repeat(4000) }] }
  assert.equal(estimateTokens([{ role: 'tool', content: [result] }]), countTokens(JSON.stringify(result)))
  assert.equal(estimateTokens([{ role: 'tool', content: 'z'.repeat(4000) }]), 1000)
  // 图片估算：宿主把图片规范到最大 2000×2000（≈5333 token），常数取略高于上界。
  assert.equal(estimateTokens([{ content: [{ type: 'text', text: 'abcd' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'x'.repeat(40000) } }] }]), 5501)
  const functionCall = { name: 'legacy', arguments: { input: 'a'.repeat(4000) } }
  assert.equal(estimateTokens([{ function_call: functionCall }]), countTokens(JSON.stringify(functionCall)))
})

test('isolated mocked context boundaries, overflow, vision, cooldown and retry', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rotate-context-'))
  const old = Object.fromEntries(['HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME'].map(k => [k, process.env[k]]))
  for (const [k, v] of Object.entries({ HOME: 'home', XDG_STATE_HOME: 'state', XDG_CONFIG_HOME: 'config' })) process.env[k] = path.join(root, v)
  t.after(() => { for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : process.env[k] = v; fs.rmSync(root, { recursive: true, force: true }) })
  const project = path.join(root, 'project')
  fs.mkdirSync(path.join(project, '.opencode'), { recursive: true })
  // 按 prefer 策略写的用例：显式固定，不随默认策略变化。
  fs.writeFileSync(path.join(project, '.opencode', 'free-rotate.json'), JSON.stringify({ strategy: 'prefer', contextReserve: 32000, explore: 0, prefer: ['small', 'medium', 'large'], retryDelayMs: 7 }))
  const model = (id, context, image = false) => ({ id, providerID: 'opencode', enabled: true, status: 'active', cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }], limit: { context, output: 8000 }, capabilities: { input: image ? ['text', 'image'] : ['text'] } })
  const hooks = {}
  const dispose = await plugin.setup({ location: { directory: project }, model: { list: async () => [model('small', 20000), model('medium', 100000, true), model('large', 200000, true)] }, event: { subscribe: async function* () {} }, session: { hook: async (name, fn) => { hooks[name] = fn } } })
  t.after(() => dispose())
  let seq = 0
  async function request(tokens, { image = false, session = `s${++seq}` } = {}) {
    const content = image ? [{ type: 'text', text: 'x'.repeat(tokens * 4) }, { type: 'image_url', image_url: { url: 'data:image/png;base64,x' } }] : 'x'.repeat(tokens * 4)
    const ev = { requestID: session, sessionID: session, kind: 'primary', request: new Request('http://localhost/mock', { method: 'POST', body: JSON.stringify({ model: 'free-rotate', messages: [{ role: 'user', content }] }) }) }
    await hooks['http.request'](ev)
    return { session, model: JSON.parse(await ev.request.text()).model }
  }
  // 断言只关心窗口/估算边界：把轮询号归零，使每次选择都从健康环首开始。
  const resetTurn = () => fs.writeFileSync(path.join(process.env.XDG_STATE_HOME, 'opencode', 'free-rotate', 'free-rotate.round-robin.json'), JSON.stringify({ version: 1, n: 0, okAt: {}, failAt: {} }))
  const pick = async (...args) => { resetTurn(); return request(...args) }
  async function response(session, status, text) { await hooks['http.response']({ requestID: session, sessionID: session, kind: 'primary', response: new Response(text, { status }) }) }
  await t.test('tool call arguments count toward context', async () => {
    const event = { requestID: 'tool', sessionID: 'tool', kind: 'primary', request: new Request('http://localhost/mock', { method: 'POST', body: JSON.stringify({ model: 'free-rotate', messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'call', type: 'function', function: { name: 'execute', arguments: 'x'.repeat(400000) } }] }] }) }) }
    await hooks['http.request'](event)
    assert.equal(JSON.parse(await event.request.text()).model, 'large')
  })
  await t.test('structured tool results count toward context', async () => {
    const event = { requestID: 'result', sessionID: 'result', kind: 'primary', request: new Request('http://localhost/mock', { method: 'POST', body: JSON.stringify({ model: 'free-rotate', messages: [{ role: 'tool', content: [{ type: 'tool_result', content: [{ type: 'text', text: 'x'.repeat(400000) }] }] }] }) }) }
    await hooks['http.request'](event)
    assert.equal(JSON.parse(await event.request.text()).model, 'large')
  })
  assert.equal((await pick(1)).model, 'medium', '20k window cannot accommodate 32k reserve')
  assert.equal((await pick(67999)).model, 'medium')
  assert.equal((await pick(68000)).model, 'medium', 'exact 100k window boundary fits')
  assert.equal((await pick(68001)).model, 'large')
  assert.equal((await pick(168000)).model, 'large', 'exact 200k window boundary fits')
  assert.equal((await pick(168001)).model, 'large', 'overflow falls back to largest available')
  assert.equal((await pick(62500, { image: true })).model, 'medium', 'image adds 5500 estimated tokens')
  assert.equal((await pick(62501, { image: true })).model, 'large')
  const overflow = await request(168001)
  await response(overflow.session, 400, 'maximum context length exceeded')
  assert.equal((await request(168001)).model, 'large', 'overflow response does not cool largest model')
  const failed = await pick(1)
  await response(failed.session, 429, 'rate limit')
  assert.equal((await request(1)).model, 'large', '429 cools preferred eligible model')
  const retry = await request(1)
  const ev = { requestID: retry.session, sessionID: retry.session, kind: 'primary', attempt: 1, model: { providerID: 'opencode', id: 'free-rotate' }, error: { status: 429, type: 'rate-limit' } }
  await hooks.retry(ev)
  assert.deepEqual(ev.decision, { retry: true, delay: 7 })
  assert.equal((await request(1)).model, 'small', 'when all fitting models cool, overflow fallback never uses cooling models')
})
