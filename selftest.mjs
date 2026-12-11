/**
 * Pure-function self test for dsh-compact-once.
 *
 *   node selftest.mjs
 *
 * Covers config normalization, the official retained-tail formula, the trigger
 * predicate, and surface-position range selection. No Host, no session, no
 * network.
 */
import assert from 'node:assert/strict'

import {
  DEFAULT_CONFIG,
  computeRetainTokens,
  normalizeConfig,
  proposeRange,
  shouldCompact,
} from './index.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

check('defaults', () => {
  const config = normalizeConfig({})
  assert.deepEqual(config, DEFAULT_CONFIG)
})

check('clamps triggerRatio and retainRatio, keeps explicit retainTokens', () => {
  assert.equal(normalizeConfig({ triggerRatio: 0.99 }).triggerRatio, 0.95)
  assert.equal(normalizeConfig({ triggerRatio: 0.01 }).triggerRatio, 0.1)
  assert.equal(normalizeConfig({ retainRatio: 0.99 }).retainRatio, 0.9)
  assert.equal(normalizeConfig({ retainTokens: 150000 }).retainTokens, 150000)
  assert.equal(normalizeConfig({ retainTokens: -1 }).retainTokens, null)
})

check('official retain formula matches the live model values', () => {
  assert.equal(computeRetainTokens({
    contextWindow: 1048576,
    reservedCompletionTokens: 256000,
    retainRatio: 0.16,
  }), 126812)
})

check('retain override and invalid inputs', () => {
  assert.equal(computeRetainTokens({
    contextWindow: 1048576,
    reservedCompletionTokens: 256000,
    retainRatio: 0.16,
    retainTokens: 150000,
  }), 150000)
  assert.equal(computeRetainTokens({ contextWindow: 0, retainRatio: 0.16 }), null)
  assert.equal(computeRetainTokens({ contextWindow: 1048576, retainRatio: 0 }), null)
  assert.equal(computeRetainTokens({
    contextWindow: 1000,
    reservedCompletionTokens: 2000,
    retainRatio: 0.16,
  }), null)
})

check('trigger predicate', () => {
  const base = {
    enabled: true,
    contextWindow: 1048576,
    minTotalTokens: 100000,
    ratio: 0.6,
  }
  assert.equal(shouldCompact({ ...base, pressureTokens: 629146 }), true)
  assert.equal(shouldCompact({ ...base, pressureTokens: 629145 }), false)
  assert.equal(shouldCompact({ ...base, pressureTokens: 600000 }), false)
  assert.equal(shouldCompact({ ...base, pressureTokens: 650000, minTotalTokens: 700000 }), false)
  assert.equal(shouldCompact({ ...base, pressureTokens: 650000, enabled: false }), false)
  assert.equal(shouldCompact({ ...base, pressureTokens: NaN }), false)
  assert.equal(shouldCompact({ ...base, pressureTokens: 650000, contextWindow: 0 }), false)
})

const surface = [100, 101, 102, 103, 104, 105, 106, 107, 108, 109]
const priced = surface.map((seq) => ({ seq, tokens: 100 }))

check('range keeps the priced tail before it', () => {
  const range = proposeRange(surface, priced, 300, false)
  assert.deepEqual(range, { startIdx: 0, endIdx: 6, start: 100, end: 106, retained: 300 })
})

check('range skips a system head', () => {
  const range = proposeRange(surface, priced, 300, true)
  assert.deepEqual(range, { startIdx: 1, endIdx: 6, start: 101, end: 106, retained: 300 })
})

check('range overshoots to the whole node that crosses the budget', () => {
  const range = proposeRange(surface, priced, 150, true)
  assert.deepEqual(range, { startIdx: 1, endIdx: 7, start: 101, end: 107, retained: 200 })
})

check('range is null when the whole surface fits in the tail', () => {
  assert.equal(proposeRange(surface, priced, 1200, false), null)
  assert.equal(proposeRange(surface, priced, 1000, true), null)
})

check('range rejects invalid budgets and surfaces', () => {
  assert.equal(proposeRange(surface, priced, 0, false), null)
  assert.equal(proposeRange(surface, priced, -1, false), null)
  assert.equal(proposeRange([], [], 100, false), null)
  assert.equal(proposeRange(surface, priced.slice(1), 100, false), null)
  assert.equal(proposeRange(surface, priced.map((node, index) => ({ ...node, seq: node.seq + (index === 0 ? 1 : 0) })), 100, false), null)
  assert.equal(proposeRange(null, priced, 100, false), null)
  assert.equal(proposeRange(surface, null, 100, false), null)
})

check('missing node tokens count as zero', () => {
  const blank = surface.map((seq) => ({ seq }))
  assert.equal(proposeRange(surface, blank, 100, true), null)
})

console.log(`\nselftest: ${passed} passed`)
