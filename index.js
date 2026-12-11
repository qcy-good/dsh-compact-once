/**
 * dsh-compact-once — Host half.
 *
 * The built-in pressure path prunes oversized tool results first and only then
 * summarizes when the prune did not bring the context back under the threshold.
 * When the pruned result sits early in the prompt, that first step rewrites the
 * cached prefix and the following summary rewrites it again: two cache misses
 * for one logical compaction.
 *
 * This plugin runs one transaction before that path can fire. It hooks the
 * awaited `agent/pre-step` waterfall with `prepend: true`, so it runs while the
 * turn is still open (the requirement of `compactRegion`) and before
 * compaction-basic's own pre-step listener. Above a soft fill ratio it prunes,
 * re-measures, and summarizes an older surface range while keeping the official
 * retained tail, so the prune's invalidation is absorbed by the summary rewrite
 * and the next request rebuilds the cache once.
 *
 * Retention follows the built-in policy exactly:
 *   retainTokens = retainRatio * (contextWindow - reservedCompletionTokens)
 * with the ratio read from the live compaction service when available.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-compact-once'
export const inject = ['agentPresets', 'tokenMeter', 'llm']

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const LOG_FILE = path.join(DSH_HOME, 'dsh-compact-once.log')
const DEFAULT_RETAIN_RATIO = 0.16
const MAX_BOUNDARY_RETRIES = 40

export const DEFAULT_CONFIG = {
  enabled: true,
  /** Compact once the request reaches this fraction of the model context window. */
  triggerRatio: 0.6,
  /** Override the live compaction retainRatio; null uses the service config. */
  retainRatio: null,
  /** Absolute retained-tail override; null derives it from the official formula. */
  retainTokens: null,
  /** Never compact below this many pressure tokens. */
  minTotalTokens: 100000,
  /** Minimum gap between two attempts in the same session. */
  cooldownMs: 60000,
  /** Resolve everything and log the decision without touching the session. */
  dryRun: false,
  /** Append decisions to ~/.dsh/dsh-compact-once.log. */
  debug: false,
}

export function normalizeConfig(raw) {
  const config = { ...DEFAULT_CONFIG }
  if (!raw || typeof raw !== 'object') return config
  if (typeof raw.enabled === 'boolean') config.enabled = raw.enabled
  if (Number.isFinite(raw.triggerRatio)) {
    config.triggerRatio = Math.min(0.95, Math.max(0.1, raw.triggerRatio))
  }
  if (Number.isFinite(raw.retainRatio)) {
    config.retainRatio = Math.min(0.9, Math.max(0.01, raw.retainRatio))
  }
  if (Number.isInteger(raw.retainTokens) && raw.retainTokens > 0) {
    config.retainTokens = raw.retainTokens
  }
  if (Number.isInteger(raw.minTotalTokens) && raw.minTotalTokens >= 0) {
    config.minTotalTokens = raw.minTotalTokens
  }
  if (Number.isFinite(raw.cooldownMs) && raw.cooldownMs >= 0) {
    config.cooldownMs = raw.cooldownMs
  }
  if (typeof raw.dryRun === 'boolean') config.dryRun = raw.dryRun
  if (typeof raw.debug === 'boolean') config.debug = raw.debug
  return config
}

/**
 * Official retained-tail budget. An explicit override wins; otherwise the
 * message budget is the context window minus the routed request's completion
 * reserve, matching compaction-basic's `resolveCompactSpec`.
 */
export function computeRetainTokens(input) {
  if (!input || typeof input !== 'object') return null
  if (Number.isInteger(input.retainTokens) && input.retainTokens > 0) return input.retainTokens
  if (!Number.isFinite(input.contextWindow) || input.contextWindow <= 0) return null
  if (!Number.isFinite(input.retainRatio) || input.retainRatio <= 0) return null
  const reserved = Number.isFinite(input.reservedCompletionTokens)
    ? Math.max(0, input.reservedCompletionTokens)
    : 0
  const messageBudget = input.contextWindow - reserved
  if (messageBudget <= 0) return null
  return Math.floor(messageBudget * input.retainRatio)
}

export function shouldCompact(input) {
  if (!input || !input.enabled) return false
  if (!Number.isFinite(input.pressureTokens) || !Number.isFinite(input.contextWindow)) return false
  if (input.contextWindow <= 0) return false
  if (input.pressureTokens < (input.minTotalTokens || 0)) return false
  return input.pressureTokens / input.contextWindow >= input.ratio
}

/**
 * Keep a recent tail of `retainTokens` and return the surface-position range
 * before it. Node 0 is skipped when it is a system/message (the compaction
 * checkpoint is never inside a range).
 */
export function proposeRange(surface, priced, retainTokens, headIsSystem) {
  if (!Array.isArray(surface) || !Array.isArray(priced)) return null
  if (surface.length === 0 || priced.length !== surface.length) return null
  for (let index = 0; index < surface.length; index += 1) {
    if (!priced[index] || priced[index].seq !== surface[index]) return null
  }
  if (!Number.isFinite(retainTokens) || retainTokens <= 0) return null
  const firstIndex = headIsSystem ? 1 : 0
  let accumulated = 0
  let keepIndex = surface.length
  for (let index = surface.length - 1; index >= 0; index -= 1) {
    accumulated += Number(priced[index].tokens) || 0
    keepIndex = index
    if (accumulated >= retainTokens) break
  }
  if (keepIndex <= firstIndex) return null
  return {
    startIdx: firstIndex,
    endIdx: keepIndex - 1,
    start: surface[firstIndex],
    end: surface[keepIndex - 1],
    retained: accumulated,
  }
}

function logLine(config, message) {
  if (!config || !config.debug) return
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true })
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`)
  } catch {
    // Debug logging must never affect the Host.
  }
}

function measurePressure(ctx, session) {
  try {
    const pressure = ctx.tokenMeter.contextPressure(session)
    if (pressure
      && Number.isFinite(pressure.pressureTokens)
      && Number.isFinite(pressure.contextWindow)) {
      return pressure
    }
  } catch {
    // Fall through to the measurement-based fallback.
  }
  return null
}

async function fallbackPressure(ctx, session) {
  try {
    const measurement = ctx.tokenMeter.measure(session)
    const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    const target = header && header.config
    if (!measurement || !target) return null
    const info = await ctx.llm.resolveModelInfo(target.provider, target.model)
    const contextWindow = info && info.context ? info.context.contextWindow : undefined
    if (!Number.isFinite(contextWindow)) return null
    return { pressureTokens: measurement.totalTokens, contextWindow }
  } catch {
    return null
  }
}

async function compactOnce(ctx, agent, config, signal, pressure) {
  const session = agent.session
  const compaction = ctx.agentPresets.serviceFor(agent, 'compaction')
  if (!compaction || typeof compaction.compactRegion !== 'function') {
    logLine(config, 'skip: compaction service unavailable')
    return
  }
  const pruner = ctx.agentPresets.serviceFor(agent, 'toolResultPruner')
  if (!config.dryRun && pruner && typeof pruner.pruneSession === 'function') {
    try {
      const pruned = pruner.pruneSession(session)
      logLine(config, `pruned count=${pruned && pruned.pruned ? pruned.pruned.length : '?'}`)
    } catch (error) {
      logLine(config, `prune failed: ${error && error.message}`)
    }
  }
  const measurement = ctx.tokenMeter.measure(session)
  const surface = Array.from(session.surface.nodes)
  if (!measurement || !Array.isArray(measurement.nodes)) {
    logLine(config, 'skip: no measurement')
    return
  }
  let headIsSystem = false
  try {
    const head = session.eventAt(surface[0])
    headIsSystem = Boolean(head && head.type === 'system/message')
  } catch {
    // Treat an unreadable head as non-system; the service validates the range.
  }
  const policy = compaction.config && typeof compaction.config === 'object' ? compaction.config : {}
  const retainRatio = config.retainRatio
    ?? (Number.isFinite(policy.retainRatio) ? policy.retainRatio : DEFAULT_RETAIN_RATIO)
  const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
  const target = header && header.config
  if (!target || !target.provider || !target.model) {
    logLine(config, 'skip: no routed target')
    return
  }
  let info
  try {
    info = await ctx.llm.resolveModelInfo(target.provider, target.model, signal)
  } catch (error) {
    logLine(config, `skip: model info failed ${error && error.message}`)
    return
  }
  const contextWindow = info && info.context ? info.context.contextWindow : undefined
  if (!Number.isFinite(contextWindow)) {
    logLine(config, 'skip: no context window')
    return
  }
  const reserved = target.maxTokens !== undefined
    ? target.maxTokens
    : (Number.isFinite(info.defaultMaxTokens) ? info.defaultMaxTokens : 0)
  const retainTokens = computeRetainTokens({
    contextWindow,
    reservedCompletionTokens: reserved,
    retainRatio,
    retainTokens: config.retainTokens,
  })
  if (!retainTokens) {
    logLine(config, 'skip: no retain budget')
    return
  }
  const proposal = proposeRange(surface, measurement.nodes, retainTokens, headIsSystem)
  if (!proposal) {
    logLine(config, 'skip: no safe range')
    return
  }
  logLine(
    config,
    `begin ${session.id} window=${contextWindow} reserved=${reserved}`
    + ` total=${measurement.totalTokens}`
    + ` fill=${pressure ? (pressure.pressureTokens / pressure.contextWindow).toFixed(3) : '?'}`
    + ` retain=${retainTokens} startIdx=${proposal.startIdx} endIdx=${proposal.endIdx}`
    + ` retained=${proposal.retained}`,
  )
  if (config.dryRun) {
    logLine(config, 'dry-run: not compacting')
    return
  }
  let endIdx = proposal.endIdx
  for (let attempt = 0; attempt <= MAX_BOUNDARY_RETRIES; attempt += 1) {
    if (endIdx <= proposal.startIdx) break
    try {
      await compaction.compactRegion(surface[proposal.startIdx], surface[endIdx], agent, signal)
      const after = ctx.tokenMeter.measure(session)
      logLine(config, `ok ${session.id} endIdx=${endIdx} attempt=${attempt} after=${after && after.totalTokens}`)
      return
    } catch (error) {
      const message = String((error && error.message) || error)
      logLine(config, `rejected endIdx=${endIdx}: ${message}`)
      if (message.includes('start seq')) return
      endIdx -= 1
    }
  }
  logLine(config, `gave up ${session.id}`)
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) return

  const subagentSessions = new Set()
  const locks = new Set()
  const cooldownUntil = new Map()

  ctx.on('subagent/start', (info) => {
    if (info && info.id) subagentSessions.add(info.id)
  })
  ctx.on('subagent/end', (info) => {
    if (info && info.id) subagentSessions.delete(info.id)
  })
  ctx.on('session/disposed', (session) => {
    if (session && session.id) {
      subagentSessions.delete(session.id)
      cooldownUntil.delete(session.id)
    }
  })
  ctx.on('session/event', (session, event) => {
    if (!session || !session.id || !event) return
    if (event.type === 'compaction/start') locks.add(session.id)
    if (event.type === 'compaction/end') locks.delete(session.id)
  })

  const handler = async ({ agent, signal }, next) => {
    if (agent && !signal.aborted && !subagentSessions.has(agent.id)) {
      try {
        const session = agent.session
        if (!locks.has(session.id)) {
          let pressure = measurePressure(ctx, session)
          if (!pressure) pressure = await fallbackPressure(ctx, session)
          if (pressure && shouldCompact({
            enabled: config.enabled,
            pressureTokens: pressure.pressureTokens,
            contextWindow: pressure.contextWindow,
            minTotalTokens: config.minTotalTokens,
            ratio: config.triggerRatio,
          })) {
            const now = Date.now()
            if ((cooldownUntil.get(session.id) || 0) <= now) {
              cooldownUntil.set(session.id, now + config.cooldownMs)
              await compactOnce(ctx, agent, config, signal, pressure)
            }
          }
        }
      } catch (error) {
        logLine(config, `pre-step failed: ${error && error.message}`)
      }
    }
    return next()
  }
  try {
    ctx.on('agent/pre-step', handler, { prepend: true })
  } catch {
    ctx.on('agent/pre-step', handler)
  }
}

export default { name, inject, apply, normalizeConfig, computeRetainTokens, shouldCompact, proposeRange }
