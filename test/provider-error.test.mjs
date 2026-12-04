import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyProviderError } from '../src/index.js'

test('classifier: only verified model-unavailable messages match', () => {
  for (const value of [
    'Model is unavailable.',
    'Upstream request failed: Model is unavailable.',
    JSON.stringify({ error: { type: 'server_error', message: 'Upstream request failed: Model is unavailable.' } }),
    { error: { message: 'Model is unavailable.' } },
    { message: 'Model is unavailable.' },
  ]) {
    assert.equal(classifyProviderError(value), 'model-unavailable', String(value))
  }

  for (const value of [
    'Bad Request',
    'Model is unavailable due to bad input',
    { error: { type: 'server_error', message: 'invalid input' } },
    { code: 'model_unavailable' },
    { error: 'Model is unavailable.' },
    null,
    undefined,
    400,
  ]) {
    assert.equal(classifyProviderError(value), 'unknown', String(value))
  }
})
