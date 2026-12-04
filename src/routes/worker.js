const express = require('express')
const router = express.Router()
const validateIdParam = require('../middleware/validateIdParam')
router.param('id', validateIdParam)
router.param('jobId', validateIdParam)
const workerAuth = require('../middleware/workerAuth')
const workerVersionGate = require('../middleware/workerVersionGate')
const workerInstanceGate = require('../middleware/workerInstanceGate')
const authRequired = require('../middleware/auth')
const { heartbeatController, pollController, resultController, statusController } = require('../controllers/workerController')

/**
 * @openapi
 * /api/worker/heartbeat:
 *   post:
 *     tags: [worker]
 *     summary: Worker heartbeat
 *     security: [{ apiKeyAuth: [] }]
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               jobId:
 *                 type: integer
 *                 nullable: true
 *                 description: >
 *                   The job id this worker currently believes it's actively processing,
 *                   or null/omitted if idle (including right after a restart with no
 *                   memory of prior work). Any 'running' job under this API key that
 *                   doesn't match is immediately reverted to 'pending'.
 *     responses:
 *       200:
 *         description: OK
 */
router.post('/heartbeat', workerAuth, workerVersionGate, workerInstanceGate, heartbeatController)

/**
 * @openapi
 * /api/worker/jobs:
 *   get:
 *     tags: [worker]
 *     summary: Claim the next pending job, if any (also acts as heartbeat)
 *     security: [{ apiKeyAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: jobId
 *         required: false
 *         schema: { type: integer }
 *         description: >
 *           The job id this worker currently believes it's actively processing,
 *           or omitted if idle. Same semantics as the heartbeat's jobId body field.
 *     responses:
 *       200:
 *         description: OK. The jobs array holds at most one job.
 */
router.get('/jobs', workerAuth, workerVersionGate, workerInstanceGate, pollController)

/**
 * @openapi
 * /api/worker/jobs/{id}/result:
 *   post:
 *     tags: [worker]
 *     summary: Submit job result
 *     security: [{ apiKeyAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [success]
 *             properties:
 *               success: { type: boolean }
 *               result: { type: object }
 *               errorMessage: { type: string }
 *     responses:
 *       200:
 *         description: OK
 *       400:
 *         description: MISSING_FIELDS
 *       404:
 *         description: JOB_NOT_FOUND
 */
router.post('/jobs/:id/result', workerAuth, workerVersionGate, resultController)

/**
 * @openapi
 * /api/worker/status:
 *   get:
 *     tags: [worker]
 *     summary: Get worker connection status (heartbeat within last 45s)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: OK
 */
router.get('/status', authRequired, statusController)

module.exports = router