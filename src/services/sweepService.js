const crypto = require('crypto')
const { Prisma } = require('@prisma/client')
const prisma = require('../utils/prisma')
const { resolveSweep } = require('../utils/sweepEngine')
const { usesTrailingTp } = require('../utils/exitsModel')
const { SWEEP_WARNING_THRESHOLD, SWEEP_ALL_RUNS_THRESHOLD } = require('../config/sweep')
const { MAX_ACTIVE_JOBS, MAX_STORED_JOBS, MAX_SWEEPS_PER_HOUR } = require('../config/quotas')
const { CATEGORIES, categoryOf } = require('../config/coinCategories')
const { MIN_WORKER_VERSION } = require('../config/worker')
const { emitToUser } = require('../utils/eventBus')
const { computeSweepDsr } = require('../utils/deflatedSharpe')
const { sendLocalizedNotificationToUser } = require('./pushService')

function stableStringify(value) {
  if (value instanceof Date) return JSON.stringify(value.toISOString())
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function computeResultHash(snapshot) {
  // Workers older than MIN_WORKER_VERSION are refused, so a result always comes from an engine
  // at least that recent. Raising it (after an engine fix) stops older results from being reused
  const engine = MIN_WORKER_VERSION || '0'
  return crypto.createHash('sha256').update(`engine:${engine}|${stableStringify(snapshot)}`).digest('hex')
}

// Potentially sweepable fields (see strategyService.validateStrategy).
function buildDefinition(strategy) {
  return {
    pairs:             strategy.pairs,
    timeframe:         strategy.timeframe,
    positionSize:      strategy.positionSize,
    exits:             strategy.exits,
    execution:         strategy.execution,
    conditions:        strategy.conditions,
  }
}

const isRuleOn = r => r.enabled !== false
const withoutEnabled = ({ enabled, ...rule }) => rule

function stripDisabledRules(conditions) {
  const clean = groups => groups
    .map(g => Array.isArray(g) ? g.filter(isRuleOn).map(withoutEnabled) : (isRuleOn(g) ? withoutEnabled(g) : null))
    .filter(g => g !== null && !(Array.isArray(g) && g.length === 0))
  return { ...conditions, entry: clean(conditions.entry), exit: clean(conditions.exit) }
}

// Rebuilds a 100% resolved strategySnapshot (no sweep marker) for ONE run.
// It's this snapshot, never the live `Strategy` row, that is sent to the worker.
function buildSnapshot(strategy, combo) {
  return {
    name:             strategy.name,
    pair:             combo.pair,
    timeframe:        combo.resolved.timeframe,
    startDate:        strategy.startDate,
    endDate:          strategy.endDate,
    initialCapital:   strategy.initialCapital,
    positionSize:     combo.resolved.positionSize,
    feeMaker:         strategy.feeMaker,
    feeTaker:         strategy.feeTaker,
    tradingHours:     strategy.tradingHours,
    exits:            combo.resolved.exits,
    execution:        combo.resolved.execution,
    conditions:       stripDisabledRules(combo.resolved.conditions),
  }
}

// Preview (for the front end, before confirmation): number of combinations + axis details.
async function previewSweep(strategyId, userId) {
  const strategy = await prisma.strategy.findFirst({ where: { id: strategyId, userId, deletedAt: null } })
  if (!strategy) throw new Error('STRATEGY_NOT_FOUND')

  const { totalRuns, axes } = resolveSweep(buildDefinition(strategy)) // throws SWEEP_TOO_LARGE si > max
  return {
    totalRuns,
    axes: axes.map(a => ({ path: a.path, count: a.values.length, values: a.values })),
    requiresConfirmation: totalRuns > SWEEP_WARNING_THRESHOLD,
  }
}

async function launchSweep(strategyId, userId, { confirmLarge = false } = {}) {
  const sweepGroupId = await prisma.$transaction(
    (tx) => createSweepTx(tx, strategyId, userId, confirmLarge),
    { timeout: 60_000, maxWait: 10_000 },
  )

  await refreshSweepGroupStatus(sweepGroupId)
  return prisma.sweepGroup.findUnique({ where: { id: sweepGroupId }, include: { jobs: true } })
}

// Everything that writes runs in one transaction: no empty group left behind on failure
async function createSweepTx(tx, strategyId, userId, confirmLarge) {
  // Row lock: concurrent launches on the same strategy run one after the other
  const locked = await tx.$queryRaw`SELECT id FROM Strategy WHERE id = ${strategyId} AND userId = ${userId} AND deletedAt IS NULL FOR UPDATE`
  if (locked.length === 0) throw new Error('STRATEGY_NOT_FOUND')
  const strategy = await tx.strategy.findFirst({ where: { id: strategyId, userId, deletedAt: null } })

  const active = await tx.backtestJob.findFirst({
    where: { strategyId, status: { in: ['pending', 'running'] } },
  })
  if (active) throw new Error('JOB_ALREADY_RUNNING')

  // The engine can't simulate a trailing TP yet: refuse rather than skew the backtest
  if (usesTrailingTp(strategy.exits)) throw new Error('TRAILING_TP_NOT_SUPPORTED')

  const definition = buildDefinition(strategy)
  const { totalRuns, combinations } = resolveSweep(definition) // throws SWEEP_TOO_LARGE if > max

  if (totalRuns > SWEEP_WARNING_THRESHOLD && !confirmLarge) {
    const err = new Error('SWEEP_CONFIRMATION_REQUIRED')
    err.totalRuns = totalRuns
    throw err
  }

  // Identical snapshots (e.g. sweeping the period of a disabled rule) run only once
  const resolvedByHash = new Map()
  const snapshots = []
  for (const combo of combinations) {
    const snapshot = buildSnapshot(strategy, combo)
    const hash = computeResultHash(snapshot)
    if (resolvedByHash.has(hash)) continue
    resolvedByHash.set(hash, true)
    snapshots.push({ combo, snapshot, hash })
  }
  const runCount = snapshots.length

  // Quotas, checked before anything is written
  const [activeJobs, storedJobs, recentSweeps] = await Promise.all([
    tx.backtestJob.count({ where: { strategy: { userId }, status: { in: ['pending', 'running'] } } }),
    tx.backtestJob.count({ where: { strategy: { userId } } }),
    runCount > 1
      ? tx.sweepGroup.count({
          where: { userId, totalRuns: { gt: 1 }, createdAt: { gt: new Date(Date.now() - 60 * 60 * 1000) } },
        })
      : 0,
  ])
  if (activeJobs + runCount > MAX_ACTIVE_JOBS || storedJobs + runCount > MAX_STORED_JOBS) {
    throw new Error('QUOTA_EXCEEDED')
  }
  if (recentSweeps >= MAX_SWEEPS_PER_HOUR) throw new Error('RATE_LIMIT_EXCEEDED')

  const sweepGroup = await tx.sweepGroup.create({
    data: {
      strategyId,
      userId,
      name:               strategy.name,
      definitionSnapshot: definition,
      totalRuns:          runCount,
      status: 'pending',
    },
  })

  const reusableJobs = await tx.backtestJob.findMany({
    where: { strategyId, status: 'done', resultHash: { in: [...resolvedByHash.keys()] } },
    orderBy: { completedAt: 'desc' },
  })
  const reuseByHash = new Map()
  for (const job of reusableJobs) {
    if (!reuseByHash.has(job.resultHash)) reuseByHash.set(job.resultHash, job)
  }

  await tx.backtestJob.createMany({
    data: snapshots.map(({ combo, snapshot, hash }) => {
      const existing = reuseByHash.get(hash)
      if (existing) {
        return {
          strategyId,
          sweepGroupId:     sweepGroup.id,
          pair:             combo.pair,
          paramValues:      combo.paramValues,
          status:           'done',
          strategySnapshot: snapshot,
          resultHash:       hash,
          reusedFromJobId:  existing.id,
          completedAt:      new Date(),
          result:           existing.result,
          pnlPercent:       existing.pnlPercent,
          pnlAbsolute:      existing.pnlAbsolute,
          finalCapital:     existing.finalCapital,
          initialCapital:   existing.initialCapital,
          totalTrades:      existing.totalTrades,
          winRate:          existing.winRate,
          maxDrawdown:      existing.maxDrawdown,
          sharpeRatio:      existing.sharpeRatio,
          durationDays:     existing.durationDays,
          profitFactor:     existing.profitFactor,
          returnStats:      existing.returnStats ?? Prisma.DbNull,
        }
      }
      return {
        strategyId,
        sweepGroupId:     sweepGroup.id,
        pair:             combo.pair,
        paramValues:      combo.paramValues,
        status:           'pending',
        strategySnapshot: snapshot,
        resultHash:       hash,
      }
    }),
  })

  return sweepGroup.id
}

async function listSweeps(userId) {
  return prisma.sweepGroup.findMany({
    where: { userId, strategy: { deletedAt: null } },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true, name: true, totalRuns: true, status: true, createdAt: true, completedAt: true,
      strategy: { select: { id: true, name: true } },
      _count: { select: { jobs: true } },
    },
  })
}

function statsFor(jobs) {
  const vals = jobs.map(j => j.pnlPercent).filter(v => v !== null && v !== undefined)
  if (vals.length === 0) return null

  const avg = vals.reduce((a, b) => a + b, 0) / vals.length
  const sorted = [...vals].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
  const variance = vals.reduce((a, b) => a + (b - avg) ** 2, 0) / vals.length

  return {
    count:           vals.length,
    avgPnlPercent:    avg,
    medianPnlPercent: median,
    stdPnlPercent:    Math.sqrt(variance),
    pctProfitable:    (vals.filter(v => v > 0).length / vals.length) * 100,
    bestPnlPercent:   Math.max(...vals),
    worstPnlPercent:  Math.min(...vals),
  }
}

async function getSweepGroup(id, userId) {
  const group = await prisma.sweepGroup.findFirst({
    where: { id, userId, strategy: { deletedAt: null } },
    include: {
      jobs: {
        select: {
          id: true,
          status: true,
          pair: true,
          paramValues: true,
          startedAt: true,
          pnlPercent: true,
          pnlAbsolute: true,
          initialCapital: true,
          finalCapital: true,
          totalTrades: true,
          winRate: true,
          maxDrawdown: true,
          sharpeRatio: true,
          returnStats: true,
          resultHash: true,
          errorMessage: true,
          jobTags: { include: { tag: true } },
        },
      },
      strategy: { select: { id: true, name: true } },
    },
  })
  if (!group) throw new Error('SWEEP_NOT_FOUND')

  const jobs = group.jobs
  const done   = jobs.filter(j => j.status === 'done')
  const failed = jobs
    .filter(j => j.status === 'error')
    .map(j => ({ id: j.id, errorMessage: j.errorMessage || null }))
  // Real work start = first run actually claimed by a worker, not the sweep's launch
  // time, since jobs can sit pending for a while before a worker picks them up.
  const startedTimes = jobs.map(j => j.startedAt).filter(Boolean)
  const startedAt = startedTimes.length ? new Date(Math.min(...startedTimes.map(d => new Date(d)))) : null
  
  const byCatMap = new Map() // key -> { key, name, jobs: [] }
  const uncategorized = []
  done.forEach(j => {
    const base = (j.pair || '').split('/')[0]
    const catKey = categoryOf(base)
    if (!catKey) { uncategorized.push(j); return }
    if (!byCatMap.has(catKey)) {
      const cat = CATEGORIES.find(c => c.key === catKey)
      byCatMap.set(catKey, { key: catKey, name: cat?.label || catKey, jobs: [] })
    }
    byCatMap.get(catKey).jobs.push(j)
  })
  const byCategory = [...byCatMap.values()].map(c => ({
    categoryId: c.key,
    name:       c.name,
    stats:      statsFor(c.jobs),
  }))
  byCategory.push({
    categoryId: null,
    name:       'Uncategorized',
    stats:      statsFor(uncategorized),
  })

  // Sensitivity by parameter: average PnL grouped by value, for each swept axis (excluding pair).
  const paramPaths = [...new Set(jobs.flatMap(j => Object.keys(j.paramValues || {})))]
  const sensitivity = paramPaths.map(path => {
    const byValue = new Map()
    done.forEach(j => {
      const v = j.paramValues?.[path]
      
      if (v === undefined) return
      const key = JSON.stringify(v)
      if (!byValue.has(key)) byValue.set(key, [])
      byValue.get(key).push(j)
    })
    return {
      path,
      values: [...byValue.entries()].map(([key, list]) => ({ value: JSON.parse(key), stats: statsFor(list) })),
    }
  })

  // DSR needs the whole sweep
  const dsrByJob = computeSweepDsr(done)
  const doneRows = done.map(({ returnStats, resultHash, ...j }) => ({ ...j, dsr: dsrByJob.get(j.id) ?? null }))

  const byPnl = (a, b) => (b.pnlPercent ?? -Infinity) - (a.pnlPercent ?? -Infinity)
  const smallSweep = doneRows.length <= SWEEP_ALL_RUNS_THRESHOLD

  return {
    id: group.id,
    strategy: group.strategy,
    status: group.status,
    totalRuns: group.totalRuns,
    createdAt: group.createdAt,
    startedAt,
    completedAt: group.completedAt,
    definition: group.definitionSnapshot,
    counts: {
      done: done.length,
      pending: jobs.filter(j => j.status === 'pending').length,
      running: jobs.filter(j => j.status === 'running').length,
      error: jobs.filter(j => j.status === 'error').length,
    },
    failed,
    global: statsFor(done),
    byCategory,
    sensitivity,
    ...(smallSweep
      ? { all: [...doneRows].sort(byPnl) }
      : { best: [...doneRows].sort(byPnl).slice(0, 10), worst: [...doneRows].sort(byPnl).slice(-10).reverse() }),
  }
}

const TERMINAL_SWEEP_STATUSES = ['done', 'partial_error', 'error']

// Called after every status transition of a BacktestJob attached to a sweep
async function refreshSweepGroupStatus(sweepGroupId, { silent = false } = {}) {
  if (!sweepGroupId) return

  // Row lock: concurrent refreshes of one group run one after the other,
  // so a stale reader can never overwrite a newer status
  const outcome = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`SELECT id FROM SweepGroup WHERE id = ${sweepGroupId} FOR UPDATE`
    if (locked.length === 0) return null

    const group = await tx.sweepGroup.findUnique({
      where: { id: sweepGroupId },
      select: { id: true, userId: true, name: true, totalRuns: true, status: true, halfwayNotified: true },
    })
    const rows = await tx.backtestJob.groupBy({
      by: ['status'],
      where: { sweepGroupId },
      _count: { _all: true },
    })
    const count = (s) => rows.find(r => r.status === s)?._count._all ?? 0
    const done = count('done')
    const failed = count('error')
    const total = rows.reduce((n, r) => n + r._count._all, 0)
    if (total === 0) return null

    const terminalCount = done + failed
    const allTerminal = terminalCount === total
    const wasTerminal = TERMINAL_SWEEP_STATUSES.includes(group.status)

    // Only report 'running' when a worker has claimed one of the jobs
    let status
    if (!allTerminal) status = count('running') > 0 ? 'running' : 'pending'
    else status = failed === 0 ? 'done' : (done > 0 ? 'partial_error' : 'error')

    const sendHalfway = !allTerminal && group.totalRuns > 1 && !group.halfwayNotified
      && terminalCount / group.totalRuns >= 0.5
    const sendCompletion = allTerminal && !wasTerminal

    await tx.sweepGroup.update({
      where: { id: sweepGroupId },
      data: {
        status,
        // Keep the first completion time, clear it if the sweep is running again
        completedAt: allTerminal ? (wasTerminal ? undefined : new Date()) : null,
        ...(sendHalfway ? { halfwayNotified: true } : {}),
      },
    })

    let singleJobId = null
    if (sendCompletion && group.totalRuns === 1) {
      const job = await tx.backtestJob.findFirst({ where: { sweepGroupId }, select: { id: true } })
      singleJobId = job ? job.id : null
    }
    return { group, status, terminalCount, failed, sendHalfway, sendCompletion, singleJobId }
  })
  if (!outcome) return

  // SSE and push go out after the commit
  const { group, status } = outcome
  emitToUser(group.userId, 'sweep:update', { sweepGroupId: group.id, status })
  if (silent) return
  if (outcome.sendHalfway) notifySweepHalfway(group, outcome.terminalCount)
  if (outcome.sendCompletion) {
    notifySweepGroupCompletion({ ...group, status }, { singleJobId: outcome.singleJobId, failed: outcome.failed })
  }
}

// Sends a one-time push once a multi-run sweep crosses 50 percent done.
// Single runs, totalRuns equal to 1, are skipped, there is no halfway point.
// The once-only flag is flipped under the group lock in refreshSweepGroupStatus
function notifySweepHalfway(g, terminalCount) {
  sendLocalizedNotificationToUser(g.userId, {
    titleKey: 'push.sweep_halfway.title',
    bodyKey: 'push.sweep_halfway.body',
    vars: { name: g.name || 'Strategy', done: terminalCount, total: g.totalRuns },
  }, `/sweep-results.html?id=${g.id}`, `sweep-${g.id}`).catch((err) => {
    console.error('Push notification failed:', err)
  })
}

// Fire and forget. A failed push must not break job or sweep finalization.
// Text is translated per subscription by sendLocalizedNotificationToUser.
// Push keys live in public/locales, lookup logic is in src/i18n/push.js.
function notifySweepGroupCompletion(g, { singleJobId, failed }) {
  const isSingleRun = g.totalRuns === 1
  const url = isSingleRun ? `/results.html?jobId=${singleJobId}` : `/sweep-results.html?id=${g.id}`
  const vars = { name: g.name || 'Strategy', total: g.totalRuns }

  let topicKey
  if (g.status === 'done') {
    topicKey = isSingleRun ? 'backtest_done' : 'sweep_done'
  } else if (g.status === 'partial_error') {
    topicKey = 'sweep_partial'
    vars.failed = failed
  } else {
    topicKey = isSingleRun ? 'backtest_failed' : 'sweep_failed'
  }

  sendLocalizedNotificationToUser(g.userId, {
    titleKey: `push.${topicKey}.title`,
    bodyKey: `push.${topicKey}.body`,
    vars,
  }, url, `sweep-${g.id}`).catch((err) => {
    console.error('Push notification failed:', err)
  })
}

module.exports = { previewSweep, launchSweep, listSweeps, getSweepGroup, refreshSweepGroupStatus }
