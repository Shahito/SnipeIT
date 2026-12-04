const { Prisma } = require('@prisma/client')
const prisma = require('../utils/prisma')
const { refreshSweepGroupStatus } = require('./sweepService')
const { psr } = require('../utils/deflatedSharpe')
const { validateResultPayload, MAX_ERROR_LEN } = require('../utils/resultValidation')
const { MAX_JOB_DURATION_MS, STALE_JOB_CUTOFF_MS } = require('../config/worker')

const JOB_TAGS_INCLUDE = { jobTags: { include: { tag: true } } }

const JOB_SELECT = {
  id: true, status: true, createdAt: true, startedAt: true, completedAt: true, errorMessage: true,
  pnlPercent: true, totalTrades: true, winRate: true, maxDrawdown: true, sharpeRatio: true,
  pair: true, sweepGroupId: true,
  sweepGroup: { select: { id: true, totalRuns: true, status: true } },
  strategy: { select: { id: true, name: true } },
  strategySnapshot: true,
  ...JOB_TAGS_INCLUDE,
}

const VALID_SORTS = ['createdAt', 'pnlPercent', 'winRate', 'maxDrawdown', 'sharpeRatio', 'totalTrades']
const VALID_STATUS = ['pending', 'running', 'done', 'error']

// sortField (whitelisted against VALID_SORTS before use) -> SQL fragment.
// 'job'   : direct column on BacktestJob
// 'sweep' : average over the group's 'done' jobs (same semantics as sweepAverages()),
//           except createdAt, which stays the group's creation date.
const SORT_SQL = {
  createdAt: { job: 'bj.createdAt', sweep: 'sg.createdAt' },
  pnlPercent: { job: 'bj.pnlPercent', sweep: "AVG(CASE WHEN bj.status = 'done' THEN bj.pnlPercent END)" },
  winRate: { job: 'bj.winRate', sweep: "AVG(CASE WHEN bj.status = 'done' THEN bj.winRate END)" },
  maxDrawdown: { job: 'bj.maxDrawdown', sweep: "AVG(CASE WHEN bj.status = 'done' THEN bj.maxDrawdown END)" },
  sharpeRatio: { job: 'bj.sharpeRatio', sweep: "AVG(CASE WHEN bj.status = 'done' THEN bj.sharpeRatio END)" },
  totalTrades: { job: 'bj.totalTrades', sweep: "AVG(CASE WHEN bj.status = 'done' THEN bj.totalTrades END)" },
}

async function listJobs(userId, { page = 1, limit = 20, sort = 'createdAt', order = 'desc', status = null, sweepGroupId = null } = {}) {
  const sortField = VALID_SORTS.includes(sort) ? sort : 'createdAt'
  const sortOrder = order === 'asc' ? 'asc' : 'desc'
  const statusFilter = status && VALID_STATUS.includes(status) ? status : null
  const take = Math.min(parseInt(limit) || 20, 9999)
  const skip = (Math.max(parseInt(page) || 1, 1) - 1) * take

  if (sweepGroupId) {
    const where = {
      strategy: { userId, deletedAt: null },
      sweepGroupId: parseInt(sweepGroupId),
      ...(statusFilter ? { status: statusFilter } : {}),
    }
    const [jobs, total] = await Promise.all([
      prisma.backtestJob.findMany({ where, orderBy: [{ [sortField]: sortOrder }, { id: sortOrder }], take, skip, select: JOB_SELECT }),
      prisma.backtestJob.count({ where }),
    ])
    return { jobs, total, page: Math.max(parseInt(page) || 1, 1), totalPages: Math.ceil(total / take) }
  }
  const orderSql = sortOrder === 'asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`
  const jobSortCol = Prisma.raw(SORT_SQL[sortField].job)
  const sweepSortExpr = Prisma.raw(SORT_SQL[sortField].sweep)

  const sweepStatusCond = statusFilter
    ? Prisma.sql`AND (sg.status = ${statusFilter} OR EXISTS (
        SELECT 1 FROM BacktestJob bj2 WHERE bj2.sweepGroupId = sg.id AND bj2.status = ${statusFilter}
      ))`
    : Prisma.empty
  const jobStatusCond = statusFilter ? Prisma.sql`AND bj.status = ${statusFilter}` : Prisma.empty

  const unionSql = Prisma.sql`
    SELECT 'sweep' AS itemType, sg.id AS id, ${sweepSortExpr} AS sortVal
    FROM SweepGroup sg
    JOIN Strategy s ON s.id = sg.strategyId
    LEFT JOIN BacktestJob bj ON bj.sweepGroupId = sg.id
    WHERE sg.userId = ${userId} AND sg.totalRuns > 1 AND s.deletedAt IS NULL
    ${sweepStatusCond}
    GROUP BY sg.id

    UNION ALL

    SELECT 'job' AS itemType, bj.id AS id, ${jobSortCol} AS sortVal
    FROM BacktestJob bj
    JOIN SweepGroup sg2 ON sg2.id = bj.sweepGroupId
    JOIN Strategy s2 ON s2.id = sg2.strategyId
    WHERE sg2.userId = ${userId} AND sg2.totalRuns = 1 AND s2.deletedAt IS NULL
    ${jobStatusCond}
  `

  const [countRow, pageRows] = await Promise.all([
    prisma.$queryRaw`SELECT COUNT(*) AS total FROM (${unionSql}) c`,
    prisma.$queryRaw`${unionSql} ORDER BY sortVal ${orderSql}, itemType, id ${orderSql} LIMIT ${take} OFFSET ${skip}`,
  ])

  const total = Number(countRow[0]?.total ?? 0)
  const sweepIds = pageRows.filter(r => r.itemType === 'sweep').map(r => r.id)
  const jobIds = pageRows.filter(r => r.itemType === 'job').map(r => r.id)

  // Hydration: only for the items on the current page (bounded by `take`),
  // not for the full history like before.
  const [sweepGroups, standaloneJobs, sweepAggs] = await Promise.all([
    sweepIds.length ? prisma.sweepGroup.findMany({
      where: { id: { in: sweepIds } },
      include: {
        strategy: { select: { id: true, name: true } },
      },
    }) : [],
    jobIds.length ? prisma.backtestJob.findMany({ where: { id: { in: jobIds } }, select: JOB_SELECT }) : [],
    sweepIds.length ? prisma.$queryRaw`
      SELECT sweepGroupId,
        AVG(CASE WHEN status = 'done' THEN pnlPercent  END) AS pnlPercent,
        AVG(CASE WHEN status = 'done' THEN sharpeRatio END) AS sharpeRatio,
        AVG(CASE WHEN status = 'done' THEN winRate     END) AS winRate,
        AVG(CASE WHEN status = 'done' THEN maxDrawdown END) AS maxDrawdown,
        AVG(CASE WHEN status = 'done' THEN totalTrades END) AS totalTrades,
        MIN(startedAt) AS startedAt
      FROM BacktestJob
      WHERE sweepGroupId IN (${Prisma.join(sweepIds)})
      GROUP BY sweepGroupId
    ` : [],
  ])

  const aggBySweepId = new Map(sweepAggs.map(a => [Number(a.sweepGroupId), a]))

  const sweepById = new Map(sweepGroups.map(g => {
    const agg = aggBySweepId.get(g.id) || {}
    return [g.id, {
      itemType: 'sweep', id: g.id, strategy: g.strategy, status: g.status,
      totalRuns: g.totalRuns, createdAt: g.createdAt, completedAt: g.completedAt,
      startedAt: agg.startedAt ?? null,
      pnlPercent: agg.pnlPercent != null ? Number(agg.pnlPercent) : null,
      sharpeRatio: agg.sharpeRatio != null ? Number(agg.sharpeRatio) : null,
      winRate: agg.winRate != null ? Number(agg.winRate) : null,
      maxDrawdown: agg.maxDrawdown != null ? Number(agg.maxDrawdown) : null,
      totalTrades: agg.totalTrades != null ? Number(agg.totalTrades) : null,
    }]
  }))
  const jobById = new Map(standaloneJobs.map(j => [j.id, { itemType: 'job', ...j }]))

  // The order determined by the SQL query is respected (it carries the real sort).
  const jobs = pageRows
    .map(r => (r.itemType === 'sweep' ? sweepById.get(r.id) : jobById.get(r.id)))
    .filter(Boolean)

  return { jobs, total, page: Math.max(parseInt(page) || 1, 1), totalPages: Math.ceil(total / take) }
}

async function getJob(id, userId) {
  const job = await prisma.backtestJob.findFirst({
    where: { id, strategy: { userId, deletedAt: null } },
    include: {
      strategy: true,
      sweepGroup: { select: { id: true, totalRuns: true, status: true } },
      ...JOB_TAGS_INCLUDE,
    },
  })
  if (!job) throw new Error('JOB_NOT_FOUND')

  const s = job.returnStats
  return { ...job, psr: s ? psr(s.sharpe, s.skew, s.kurtosis, s.obs) : null }
}

async function cancelJob(id, userId) {
  const job = await prisma.backtestJob.findFirst({
    where: { id, strategy: { userId, deletedAt: null } },
  })
  if (!job) throw new Error('JOB_NOT_FOUND')
  if (job.status !== 'pending') throw new Error('JOB_NOT_CANCELABLE')

  // Conditional write: a worker may have claimed the job since the check above
  const cancelled = await prisma.backtestJob.updateMany({
    where: { id, status: 'pending' },
    data: { status: 'error', errorMessage: 'Cancelled by user' },
  })
  if (cancelled.count === 0) throw new Error('JOB_NOT_CANCELABLE')

  const updated = await prisma.backtestJob.findUnique({ where: { id } })
  await refreshSweepGroupStatus(job.sweepGroupId)
  return updated
}

// Worker-side

async function claimPendingJobs(apiKeyId, userId) {
  const potentialJobs = await prisma.backtestJob.findMany({
    where: {
      status: 'pending',
      strategy: { userId: userId, deletedAt: null },
    },
    orderBy: { createdAt: 'asc' },
    take: 5,
  })

  // One job per claim: take the first candidate we win (optimistic locking)
  for (const job of potentialJobs) {
    const claimAttempt = await prisma.backtestJob.updateMany({
      where: {
        id: job.id,
        status: 'pending',
      },
      data: {
        status: 'running',
        claimedAt: new Date(),
        startedAt: new Date(),
        apiKeyId,
        lastApiKeyId: null,
      },
    })

    if (claimAttempt.count > 0) {
      const fullJob = await prisma.backtestJob.findUnique({ where: { id: job.id } })
      await refreshSweepGroupStatus(job.sweepGroupId) // notify SSE clients
      return [{ id: fullJob.id, strategy: fullJob.strategySnapshot }]
    }
  }

  return []
}

async function submitResult(jobId, apiKeyId, userId, payload) {
  // Accept a running job of this key, or one reset from this key and not reclaimed yet
  const job = await prisma.backtestJob.findFirst({
    where: {
      id: jobId,
      strategy: { userId },
      OR: [
        { status: 'running', apiKeyId },
        { status: 'pending', lastApiKeyId: apiKeyId },
      ],
    },
  })
  if (!job) {
    // Retry of a result already stored (response lost): answer with the existing job, write nothing
    const finished = await prisma.backtestJob.findFirst({
      where: { id: jobId, apiKeyId, status: 'done', strategy: { userId } },
    })
    if (finished) return finished
    throw new Error('JOB_NOT_FOUND')
  }

  // A malformed result is deterministic: fail the job now instead of looping on resets
  const invalidReason = validateResultPayload(payload)
  if (invalidReason) {
    await prisma.backtestJob.update({
      where: { id: jobId },
      data: {
        status: 'error',
        apiKeyId,
        completedAt: new Date(),
        result: null,
        errorMessage: `Invalid result: ${invalidReason}`,
      },
    })
    await refreshSweepGroupStatus(job.sweepGroupId)
    throw new Error('INVALID_RESULT')
  }

  const { success, result, errorMessage } = payload

  // Conditional write: a concurrent reset or completion must not be overwritten
  const written = await prisma.backtestJob.updateMany({
    where: {
      id: jobId,
      OR: [
        { status: 'running', apiKeyId },
        { status: 'pending', lastApiKeyId: apiKeyId },
      ],
    },
    data: {
      status: success ? 'done' : 'error',
      lastApiKeyId: null,
      apiKeyId,
      completedAt: new Date(),
      result: success ? result : null,
      errorMessage: success ? null : String(errorMessage || 'Worker error').slice(0, MAX_ERROR_LEN),
      ...(success && result ? {
        pnlPercent: result.pnlPercent ?? null,
        pnlAbsolute: result.pnlAbsolute ?? null,
        finalCapital: result.finalCapital ?? null,
        initialCapital: result.initialCapital ?? null,
        totalTrades: result.totalTrades ?? null,
        winRate: result.winRate ?? null,
        maxDrawdown: result.maxDrawdown ?? null,
        sharpeRatio: result.sharpeRatio ?? null,
        durationDays: result.durationDays ?? null,
        profitFactor: result.profitFactor ?? null,
        returnStats: result.returnStats ?? Prisma.DbNull,
      } : {}),
    },
  })
  if (written.count === 0) throw new Error('JOB_NOT_FOUND')
  const updated = await prisma.backtestJob.findUnique({ where: { id: jobId } })

  await refreshSweepGroupStatus(job.sweepGroupId)
  return updated
}

// After this many times a job has been bounced back to 'pending' because its
// worker apparently lost track of it, stop retrying and mark it 'error'
const MAX_JOB_RESET_ATTEMPTS = 3

// Shared by reconcileInFlightJob (immediate, per heartbeat/poll) and
// timeoutStaleJobs (30s cron safety net)
async function reviveOrFailJobs(jobs, errorMessage) {
  if (jobs.length === 0) return

  const toRetry = jobs.filter(j => j.resetCount < MAX_JOB_RESET_ATTEMPTS)
  const toFail = jobs.filter(j => j.resetCount >= MAX_JOB_RESET_ATTEMPTS)

  if (toRetry.length) {
    // Group by previous key so each job remembers who held it
    const idsByKey = new Map()
    for (const j of toRetry) {
      const key = j.apiKeyId ?? null
      if (!idsByKey.has(key)) idsByKey.set(key, [])
      idsByKey.get(key).push(j.id)
    }
    await Promise.all([...idsByKey].map(([lastApiKeyId, ids]) =>
      prisma.backtestJob.updateMany({
        where: { id: { in: ids }, status: 'running' },
        data: {
          status: 'pending',
          claimedAt: null,
          startedAt: null,
          apiKeyId: null,
          lastApiKeyId,
          resetCount: { increment: 1 },
        },
      })
    ))
  }

  if (toFail.length) {
    await prisma.backtestJob.updateMany({
      where: { id: { in: toFail.map(j => j.id) }, status: 'running' },
      data: {
        status: 'error',
        completedAt: new Date(),
        errorMessage: `${errorMessage} (gave up after ${MAX_JOB_RESET_ATTEMPTS} reset attempts)`,
      },
    })
  }

  const affectedGroups = [...new Set(jobs.map(j => j.sweepGroupId).filter(Boolean))]
  await Promise.all(affectedGroups.map(refreshSweepGroupStatus))
}

// Called on every worker heartbeat/poll. reportedJobId is the job (or null)
// the worker currently believes it's actively processing.
async function reconcileInFlightJob(apiKeyId, reportedJobId) {
  const orphaned = await prisma.backtestJob.findMany({
    where: {
      status: 'running',
      apiKeyId,
      ...(reportedJobId ? { id: { not: reportedJobId } } : {}),
    },
    select: { id: true, sweepGroupId: true, resetCount: true, apiKeyId: true },
  })
  await reviveOrFailJobs(orphaned, 'Worker lost track of this job')
}

// Secondary safety net for a different scenario than reconcileInFlightJob:
// the worker process is stuck/hung and has stopped heartbeating entirely
async function timeoutStaleJobs() {
  const cutoff = new Date(Date.now() - STALE_JOB_CUTOFF_MS)
  const stale = await prisma.backtestJob.findMany({
    where: {
      status: 'running',
      OR: [
        { apiKeyId: null },
        { apiKey: { lastHeartbeat: { lt: cutoff } } },
        { apiKey: { lastHeartbeat: null } },
      ],
    },
    select: { id: true, sweepGroupId: true, resetCount: true, apiKeyId: true },
  })
  await reviveOrFailJobs(stale, 'Worker disconnected')

  // Jobs that keep heartbeating but never finish: fail them, a retry would loop the same way
  const tooLong = await prisma.backtestJob.findMany({
    where: {
      status: 'running',
      startedAt: { lt: new Date(Date.now() - MAX_JOB_DURATION_MS) },
    },
    select: { id: true, sweepGroupId: true },
  })
  if (tooLong.length === 0) return

  await prisma.backtestJob.updateMany({
    where: { id: { in: tooLong.map(j => j.id) }, status: 'running' },
    data: {
      status: 'error',
      completedAt: new Date(),
      lastApiKeyId: null,
      errorMessage: `Exceeded max duration (${Math.round(MAX_JOB_DURATION_MS / 60000)} min)`,
    },
  })
  const groupIds = [...new Set(tooLong.map(j => j.sweepGroupId))]
  await Promise.all(groupIds.map(refreshSweepGroupStatus))
}

module.exports = {
  listJobs, getJob, cancelJob, claimPendingJobs, submitResult,
  reconcileInFlightJob, timeoutStaleJobs,
}
