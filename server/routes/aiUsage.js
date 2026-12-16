const express = require('express')
const verificaUtente = require('../middleware/auth')
const { supabase } = require('../config')

const PLANS = new Set(['base', 'ai', 'trial', 'legacy'])
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function finiteNonNegative(value, max) {
  return value === null || (Number.isSafeInteger(value) && value >= 0 && value <= max)
}

function validAiCap(key, value, maxInteger = 1_000_000_000) {
  if (value === null) return true
  if (key.endsWith('CostUsd')) return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100_000 && Math.round(value * 100) === value * 100
  return finiteNonNegative(value, maxInteger)
}

function createAiUsageRouter({ db = supabase, verifyUser = verificaUtente } = {}) {
  const router = express.Router()

  async function actor(req, res, admin = false) {
    let user
    try { user = await verifyUser(req, res) } catch { res.status(401).json({ code: 'UNAUTHORIZED' }); return null }
    if (!user) return null
    if (admin) {
      const { data, error } = await db.from('profiles').select('is_admin').eq('id', user.id).maybeSingle()
      if (error) { res.status(503).json({ code: 'ADMIN_AUTHORIZATION_UNAVAILABLE' }); return null }
      if (data?.is_admin !== true) { res.status(403).json({ code: 'ADMIN_REQUIRED' }); return null }
    }
    return user
  }

  router.get('/api/ai/usage', async (req, res) => {
    const user = await actor(req, res)
    if (!user) return
    if (process.env.PC_AI_METERING_ENABLED !== 'true') {
      return res.set('Cache-Control', 'no-store').json({ available: false, limitsConfigured: false })
    }
    const { data, error } = await db.rpc('saas_ai_user_usage', { p_account: user.id })
    if (error || !data) return res.status(503).json({ code: 'AI_USAGE_UNAVAILABLE' })
    return res.set('Cache-Control', 'no-store').json({ ...data, meterEnabled: process.env.PC_AI_METERING_ENABLED === 'true' })
  })

  router.get('/api/saas/admin/ai', async (req, res) => {
    const user = await actor(req, res, true)
    if (!user) return
    const rawSince = typeof req.query.since === 'string' ? Date.parse(req.query.since) : NaN
    const oldestAllowed = Date.now() - 366 * 24 * 60 * 60 * 1000
    const since = Number.isFinite(rawSince) ? new Date(Math.max(rawSince, oldestAllowed)).toISOString() : null
    const { data, error } = await db.rpc('saas_ai_admin_snapshot', { p_actor: user.id, p_since: since })
    if (error || !data) return res.status(error ? 503 : 403).json({ code: error ? 'AI_ADMIN_UNAVAILABLE' : 'ADMIN_REQUIRED' })
    return res.set('Cache-Control', 'no-store').json(data)
  })

  router.patch('/api/saas/admin/ai/policy', express.json({ limit: '16kb' }), async (req, res) => {
    const user = await actor(req, res, true)
    if (!user) return
    const b = req.body || {}
    const optionalCaps = ['monthlyRequests', 'monthlyInputTokens', 'monthlyOutputTokens', 'monthlyAudioSeconds', 'monthlyCostUsd', 'trialTotalRequests', 'trialTotalAudioSeconds', 'trialTotalCostUsd', 'globalCostUsd']
    const normalized = Object.fromEntries(optionalCaps.map(k => [k, b[k] === undefined || b[k] === '' ? null : b[k]]))
    if (!PLANS.has(b.plan) || typeof b.enabled !== 'boolean' || typeof b.enforcementEnabled !== 'boolean' || typeof b.hardDisabled !== 'boolean'
      || optionalCaps.some(k => !validAiCap(k, normalized[k]))) {
      return res.status(400).json({ code: 'AI_POLICY_INVALID' })
    }
    const micro = key => normalized[key] === null ? null : Math.round(normalized[key] * 1_000_000)
    const { data, error } = await db.rpc('saas_ai_admin_set_policy', {
      p_actor: user.id, p_plan: b.plan, p_enabled: b.enabled,
      p_requests: normalized.monthlyRequests, p_input: normalized.monthlyInputTokens,
      p_output: normalized.monthlyOutputTokens, p_audio: normalized.monthlyAudioSeconds,
      p_cost: micro('monthlyCostUsd'), p_trial_requests: normalized.trialTotalRequests,
      p_trial_audio: normalized.trialTotalAudioSeconds, p_trial_cost: micro('trialTotalCostUsd'),
      p_enforcement: b.enforcementEnabled, p_hard_disabled: b.hardDisabled,
      p_global_cost: micro('globalCostUsd'),
    })
    if (error) return res.status(503).json({ code: 'AI_POLICY_UPDATE_UNAVAILABLE' })
    if (data !== 'ok') return res.status(data === 'forbidden' ? 403 : 400).json({ code: data === 'forbidden' ? 'ADMIN_REQUIRED' : 'AI_POLICY_INVALID' })
    return res.json({ ok: true })
  })

  router.patch('/api/saas/admin/ai/accounts/:id', express.json({ limit: '8kb' }), async (req, res) => {
    const user = await actor(req, res, true)
    if (!user) return
    const { id } = req.params
    const b = req.body || {}
    const { suspended, reasonCode = null } = b
    const overrideEnabled = b.limitsOverrideEnabled === true
    const accountCaps = ['monthlyRequests','monthlyInputTokens','monthlyOutputTokens','monthlyAudioSeconds','monthlyCostUsd','trialTotalRequests','trialTotalAudioSeconds','trialTotalCostUsd']
    const normalized = Object.fromEntries(accountCaps.map(k => [k, b[k] === undefined || b[k] === '' ? null : b[k]]))
    if (!UUID.test(id) || typeof suspended !== 'boolean' || (b.limitsOverrideEnabled !== undefined && typeof b.limitsOverrideEnabled !== 'boolean')
      || (reasonCode !== null && (typeof reasonCode !== 'string' || !/^[a-z0-9_]{1,48}$/.test(reasonCode)))
      || accountCaps.some(k => !validAiCap(k, normalized[k]))) {
      return res.status(400).json({ code: 'AI_ACCOUNT_CONTROL_INVALID' })
    }
    const micro = key => normalized[key] === null ? null : Math.round(normalized[key] * 1_000_000)
    const { data, error } = await db.rpc('saas_ai_admin_set_account', {
      p_actor: user.id, p_account: id, p_suspended: suspended, p_reason: reasonCode, p_override_enabled: overrideEnabled,
      p_monthly_requests: normalized.monthlyRequests, p_monthly_input: normalized.monthlyInputTokens,
      p_monthly_output: normalized.monthlyOutputTokens, p_monthly_audio: normalized.monthlyAudioSeconds,
      p_monthly_cost: micro('monthlyCostUsd'), p_trial_requests: normalized.trialTotalRequests,
      p_trial_audio: normalized.trialTotalAudioSeconds, p_trial_cost: micro('trialTotalCostUsd'),
    })
    if (error) return res.status(503).json({ code: 'AI_ACCOUNT_CONTROL_UNAVAILABLE' })
    if (data !== 'ok') return res.status(data === 'forbidden' ? 403 : 400).json({ code: data === 'forbidden' ? 'ADMIN_REQUIRED' : 'AI_ACCOUNT_CONTROL_INVALID' })
    return res.json({ ok: true })
  })

  return router
}

module.exports = { createAiUsageRouter, finiteNonNegative, validAiCap }
