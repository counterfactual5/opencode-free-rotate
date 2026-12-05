import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { recordUnavailable, clearUnavailableHistory, readCooldowns, writeCooldown } from '../src/index.js'

test('unavailable backoff persists, coalesces, caps and resets without clearing other cooldowns', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotate-backoff-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'state.json')
  const base = 30 * 60_000
  let now = 1_000_000
  assert.equal(recordUnavailable(file, 'a', base, now).result, now + base)
  assert.equal(recordUnavailable(file, 'a', base, now + 10).result, now + base)
  assert.equal(recordUnavailable(file, 'a', base, now + base + 1, now + 10).result, now + base, 'late in-flight failure stays in its period')
  for (let n = 1; n <= 9; n++) {
    now += Math.min(24 * 60 * 60_000, base * 2 ** (n - 1))
    assert.equal(recordUnavailable(file, 'a', base, now).result, now + Math.min(24 * 60 * 60_000, base * 2 ** n))
  }
  writeCooldown(file, 'b', now + base, 'http-429', now)
  clearUnavailableHistory(file, 'a', now - 1, now + 1)
  assert.ok(JSON.parse(fs.readFileSync(file)).unavailableHistory.a, 'stale success must not erase newer failure')
  clearUnavailableHistory(file, 'a', now + 1, now + 2)
  assert.equal(JSON.parse(fs.readFileSync(file)).unavailableHistory.a, undefined)
  assert.equal(readCooldowns(file, now + 2).get('b').reason, 'http-429')
  now += 24 * 60 * 60_000
  assert.equal(recordUnavailable(file, 'a', base, now).result, now + base)
})

test('lock contention fails closed without overwriting persisted state', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotate-lock-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'state.json')
  recordUnavailable(file, 'a', 1000, 10000)
  const before = fs.readFileSync(file, 'utf8')
  fs.mkdirSync(`${file}.lock`)
  assert.throws(() => clearUnavailableHistory(file, 'a', 11000, 12000), /lock unavailable/)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
})
