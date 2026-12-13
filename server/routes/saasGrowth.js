const crypto = require('node:crypto')
const express = require('express')
const rateLimit = require('express-rate-limit')
const verificaUtente = require('../middleware/auth')
const { supabase } = require('../config')

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const referralCodePattern = /^[A-F0-9]{16}$/
const promoCodePattern = /^[A-Z0-9][A-Z0-9_-]{2,31}$/
const planCents = { base: { monthly: 399, annual: 3830 }, pro: { monthly: 999, annual: 9590 } }
const signupLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: true,
  legacyHeaders: false, message: { code: 'REFERRAL_RATE_LIMITED' } })

function normalizedEmail(value) { return typeof value === 'string' ? value.trim().toLowerCase() : '' }
function sha256(value) { return crypto.createHash('sha256').update(value, 'utf8').digest('hex') }
function safeCode() { return crypto.randomBytes(8).toString('hex').toUpperCase() }
function statusFor(result) {
  if (result === 'forbidden') return 403
  if (result === 'not_found') return 404
  if (['code_exists','promo_exhausted','user_limit','operation_conflict','operation_closed','discount_too_large','revoked_immutable'].includes(result)) return 409
  if (result === 'invalid' || result === 'invalid_code' || result === 'self_referral' || result === 'already_claimed') return 400
  return 503
}

function createSaasGrowthRouter({ db = supabase, verifyUser = verificaUtente, isAdmin = null, publicOrigin = 'https://previcloud.it', stripeTestClientFactory = null } = {}) {
  const router = express.Router()
  router.use('/api/saas', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next() })

  async function requireUser(req, res) {
    try { return await verifyUser(req, res) } catch { res.status(401).json({ code: 'UNAUTHORIZED' }); return null }
  }
  async function requireAdmin(user, res) {
    if (isAdmin) {
      try {
        if (await isAdmin(user)) return true
        res.status(403).json({ code: 'ADMIN_REQUIRED' }); return false
      } catch { res.status(503).json({ code: 'ADMIN_AUTHORIZATION_UNAVAILABLE' }); return false }
    }
    const { data, error } = await db.from('profiles').select('is_admin').eq('id', user.id).maybeSingle()
    if (error) { res.status(503).json({ code: 'ADMIN_AUTHORIZATION_UNAVAILABLE' }); return false }
    if (data?.is_admin !== true) { res.status(403).json({ code: 'ADMIN_REQUIRED' }); return false }
    return true
  }
  async function rpc(name, args) {
    const { data, error } = await db.rpc(name, args)
    if (error) throw new Error('growth_store_unavailable')
    return data
  }

  async function adminActor(req, res) {
    const user = await requireUser(req, res)
    if (!user || !(await requireAdmin(user, res))) return null
    return user
  }

  router.get('/api/saas/admin/dashboard', async (req, res) => {
    try {
      const user = await adminActor(req, res); if (!user) return
      const data = await rpc('saas_admin_dashboard_snapshot', { p_actor: user.id })
      if (!data) return res.status(403).json({ code: 'ADMIN_REQUIRED' })
      return res.json({ ...data, revenue: { available: false, reason: 'invoice_amounts_not_persisted' } })
    } catch { return res.status(503).json({ code: 'ADMIN_DASHBOARD_UNAVAILABLE' }) }
  })

  router.get('/api/saas/admin/users', async (req, res) => {
    try {
      const user = await adminActor(req, res); if (!user) return
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''
      const page = req.query.page == null ? 1 : Number(req.query.page)
      const pageSize = req.query.pageSize == null ? 25 : Number(req.query.pageSize)
      if (q.length > 120 || !Number.isInteger(page) || !Number.isInteger(pageSize)) return res.status(400).json({ code: 'INVALID_USER_SEARCH' })
      const result = await rpc('saas_admin_search_users', { p_actor: user.id, p_query: q || null, p_page: page, p_page_size: pageSize })
      if (!result) return res.status(403).json({ code: 'ADMIN_REQUIRED' })
      return res.json(result)
    } catch (error) {
      if (String(error?.message) === 'invalid admin search') return res.status(400).json({ code: 'INVALID_USER_SEARCH' })
      return res.status(503).json({ code: 'ADMIN_USERS_UNAVAILABLE' })
    }
  })

  router.get('/api/saas/admin/subscriptions', async (req, res) => {
    try {
      const user = await adminActor(req, res); if (!user) return
      const limit = req.query.limit == null ? 100 : Number(req.query.limit)
      if (!Number.isInteger(limit)) return res.status(400).json({ code: 'INVALID_SUBSCRIPTION_LIMIT' })
      const result = await rpc('saas_admin_list_subscriptions', { p_actor: user.id, p_limit: limit })
      if (!result) return res.status(403).json({ code: 'ADMIN_REQUIRED' })
      return res.json(result)
    } catch { return res.status(503).json({ code: 'ADMIN_SUBSCRIPTIONS_UNAVAILABLE' }) }
  })

  router.post('/api/saas/admin/subscriptions/:id/test-cancellation', async (req, res) => {
    try {
      const user = await adminActor(req, res); if (!user) return
      const subscriptionId = req.params.id
      const { operationId, cancelAtPeriodEnd, reason } = req.body || {}
      if (!/^sub_[A-Za-z0-9]+$/.test(subscriptionId) || !uuid.test(operationId) || typeof cancelAtPeriodEnd !== 'boolean' ||
          typeof reason !== 'string' || reason.trim().length < 1 || reason.trim().length > 300 ||
          Object.keys(req.body || {}).some((key) => !['operationId','cancelAtPeriodEnd','reason'].includes(key))) {
        return res.status(400).json({ code: 'INVALID_TEST_SUBSCRIPTION_ACTION' })
      }
      if (process.env.PC_ENABLE_PRODUCTION_BILLING_TEST !== 'true' ||
          !/^sk_test_[A-Za-z0-9]+$/.test(process.env.STRIPE_BILLING_TEST_SECRET_KEY || '')) {
        return res.status(409).json({ code: 'STRIPE_TEST_BILLING_DISABLED' })
      }
      const begun = await rpc('saas_admin_begin_test_subscription_action', {
        p_actor: user.id, p_operation: operationId, p_subscription: subscriptionId,
        p_cancel_at_period_end: cancelAtPeriodEnd, p_reason: reason.trim(),
      })
      if (begun?.result === 'forbidden') return res.status(403).json({ code: 'ADMIN_REQUIRED' })
      if (begun?.result === 'completed') return res.json({ result: 'duplicate', periodEnd: begun.period_end })
      if (begun?.result !== 'ready' || !begun.customer_id || !begun.account_id) {
        const status = begun?.result === 'not_found' ? 404 : begun?.result === 'busy' ? 409 : 503
        return res.status(status).json({ code: begun?.result || 'TEST_SUBSCRIPTION_ACTION_UNAVAILABLE' })
      }
      const stripe = stripeTestClientFactory
        ? await stripeTestClientFactory(process.env.STRIPE_BILLING_TEST_SECRET_KEY)
        : new (require('stripe'))(process.env.STRIPE_BILLING_TEST_SECRET_KEY, { timeout: 10000, maxNetworkRetries: 0 })
      const subscription = await stripe.subscriptions.retrieve(subscriptionId)
      if (subscription.livemode !== false || subscription.customer !== begun.customer_id) {
        return res.status(409).json({ code: 'STRIPE_TEST_SUBSCRIPTION_IDENTITY_MISMATCH' })
      }
      if (subscription.status === 'canceled') return res.status(409).json({ code: 'SUBSCRIPTION_ALREADY_CANCELED' })
      if (!['active','past_due','trialing'].includes(subscription.status)) return res.status(409).json({ code: 'SUBSCRIPTION_NOT_MANAGEABLE' })
      const updated = await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: cancelAtPeriodEnd },
        { idempotencyKey: `pc-admin-cancel-${operationId}` })
      if (updated.livemode !== false || updated.customer !== begun.customer_id || updated.cancel_at_period_end !== cancelAtPeriodEnd) {
        return res.status(502).json({ code: 'STRIPE_TEST_ACTION_NOT_CONFIRMED' })
      }
      const completed = await rpc('saas_admin_complete_test_subscription_action', {
        p_actor: user.id, p_operation: operationId, p_period_end: new Date((updated.current_period_end || Math.floor(Date.parse(begun.period_end) / 1000)) * 1000).toISOString(),
      })
      if (!['ok','duplicate'].includes(completed)) return res.status(503).json({ code: 'TEST_SUBSCRIPTION_AUDIT_PENDING' })
      return res.json({ result: completed, cancelAtPeriodEnd: updated.cancel_at_period_end, periodEnd: updated.current_period_end ? new Date(updated.current_period_end * 1000).toISOString() : begun.period_end })
    } catch { return res.status(503).json({ code: 'TEST_SUBSCRIPTION_ACTION_UNAVAILABLE' }) }
  })

  router.get('/api/saas/admin/referrals/report', async (req, res) => {
    try {
      const user = await adminActor(req, res); if (!user) return
      const limit = req.query.limit == null ? 100 : Number(req.query.limit)
      if (!Number.isInteger(limit)) return res.status(400).json({ code: 'INVALID_REFERRAL_LIMIT' })
      const result = await rpc('saas_admin_referral_report', { p_actor: user.id, p_limit: limit })
      if (!result) return res.status(403).json({ code: 'ADMIN_REQUIRED' })
      return res.json(result)
    } catch { return res.status(503).json({ code: 'ADMIN_REFERRALS_UNAVAILABLE' }) }
  })

  router.get('/api/saas/admin/system', async (req, res) => {
    try {
      const user = await adminActor(req, res); if (!user) return
      const data = await rpc('saas_admin_dashboard_snapshot', { p_actor: user.id })
      if (!data) return res.status(403).json({ code: 'ADMIN_REQUIRED' })
      const enabled = (name) => process.env[name] === 'true'
      return res.json({
        backend: 'ok', database: 'ok', environment: process.env.PC_ENVIRONMENT || 'unknown',
        flags: {
          saas: enabled('PC_ENABLE_PRODUCTION_SAAS'),
          billingTest: enabled('PC_ENABLE_PRODUCTION_BILLING_TEST'),
          billingLive: enabled('PC_ENABLE_PRODUCTION_STRIPE_BILLING'),
          worker: enabled('PC_ENABLE_BILLING_TEST_WORKER'),
          saasGates: enabled('PC_ENABLE_PRODUCTION_SAAS_GATES'),
        },
        billingQueue: data.system || { available: false },
      })
    } catch { return res.status(503).json({ code: 'ADMIN_SYSTEM_UNAVAILABLE' }) }
  })

  router.get('/api/saas/admin/accounts/:id', async (req, res) => {
    try {
      const user = await adminActor(req, res); if (!user) return
      if (!uuid.test(req.params.id)) return res.status(400).json({ code: 'INVALID_ACCOUNT' })
      const result = await rpc('saas_admin_inspect_v15', { p_actor: user.id, p_account: req.params.id })
      if (result?.result === 'forbidden') return res.status(403).json({ code: 'ADMIN_REQUIRED' })
      if (result?.result !== 'ok') return res.status(404).json({ code: 'ACCOUNT_NOT_FOUND' })
      return res.json(result)
    } catch { return res.status(503).json({ code: 'ADMIN_ACCOUNT_UNAVAILABLE' }) }
  })

  router.post('/api/saas/admin/accounts/:id/grants', async (req, res) => {
    try {
      const user = await adminActor(req, res); if (!user) return
      const { operationId, action, reason, plan, kind, endsAt, grantId } = req.body || {}
      if (!uuid.test(req.params.id) || !uuid.test(operationId) || typeof reason !== 'string' || reason.trim().length < 1 || reason.length > 300 ||
          !['grant','revoke'].includes(action) ||
          (action === 'grant' && (!['base','ai'].includes(plan) || !['manual','promotion','extension'].includes(kind) ||
            typeof endsAt !== 'string' || !Number.isFinite(Date.parse(endsAt)))) ||
          (action === 'revoke' && !uuid.test(grantId))) return res.status(400).json({ code: 'INVALID_GRANT_REQUEST' })
      const result = await rpc('saas_admin_change_v15', {
        p_actor: user.id, p_account: req.params.id, p_operation: operationId, p_action: action, p_reason: reason.trim(),
        ...(action === 'grant' ? { p_plan: plan, p_kind: kind, p_ends_at: endsAt } : { p_grant: grantId }),
      })
      if (result === 'forbidden') return res.status(403).json({ code: 'ADMIN_REQUIRED' })
      if (!['ok','duplicate'].includes(result)) return res.status(statusFor(result)).json({ code: result || 'ADMIN_GRANT_UNAVAILABLE' })
      return res.json({ result })
    } catch { return res.status(503).json({ code: 'ADMIN_GRANT_UNAVAILABLE' }) }
  })

  router.post('/api/saas/referrals/signup-claim', signupLimiter, async (req, res) => {
    try {
      const email = normalizedEmail(req.body?.email)
      const code = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : ''
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || !referralCodePattern.test(code)) {
        return res.status(400).json({ code: 'INVALID_REFERRAL_INPUT' })
      }
      const claimToken = crypto.randomBytes(32).toString('base64url')
      const result = await rpc('saas_referral_prepare_signup', {
        p_code: code, p_email: email, p_email_hash: sha256(email), p_token_hash: sha256(claimToken),
        p_expires: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      })
      if (result !== 'prepared') return res.status(statusFor(result)).json({ code: result || 'REFERRAL_UNAVAILABLE' })
      return res.json({ claimToken })
    } catch { return res.status(503).json({ code: 'REFERRAL_UNAVAILABLE' }) }
  })

  router.post('/api/saas/referrals/complete-signup', async (req, res) => {
    try {
      const user = await requireUser(req, res)
      if (!user) return
      const email = normalizedEmail(user.email)
      const token = user.user_metadata?.pc_referral_claim_token
      if (!token) return res.json({ result: 'none' })
      if (!email || !user.email_confirmed_at || !/^[A-Za-z0-9_-]{32,64}$/.test(token)) {
        return res.status(403).json({ code: 'VERIFIED_EMAIL_REQUIRED' })
      }
      const result = await rpc('saas_referral_complete_signup', {
        p_account: user.id, p_email: email, p_email_hash: sha256(email), p_token_hash: sha256(token),
      })
      if (result === 'claimed' || result === 'already_attributed') return res.json({ result })
      return res.status(statusFor(result)).json({ code: result || 'REFERRAL_UNAVAILABLE' })
    } catch { return res.status(503).json({ code: 'REFERRAL_UNAVAILABLE' }) }
  })

  router.get('/api/saas/referrals/me', async (req, res) => {
    try {
      const user = await requireUser(req, res)
      if (!user) return
      let code
      for (let attempt = 0; attempt < 4; attempt++) {
        const candidate = safeCode()
        const registered = await rpc('saas_referral_register_code', { p_account: user.id, p_code: candidate })
        if (registered === 'collision') continue
        if (typeof registered !== 'string' || !referralCodePattern.test(registered)) throw new Error('referral_code_unavailable')
        code = registered
        break
      }
      if (!code) throw new Error('referral_code_unavailable')
      await rpc('saas_w21_expire_referral_credits', { p_account: user.id })
      const dashboard = await rpc('saas_referral_dashboard', { p_account: user.id })
      if (!dashboard) throw new Error('referral_dashboard_unavailable')
      const link = new URL('/login', publicOrigin)
      link.searchParams.set('ref', code)
      return res.json({ ...dashboard, link: link.href })
    } catch { return res.status(503).json({ code: 'REFERRAL_UNAVAILABLE' }) }
  })

  router.get('/api/saas/admin/promotions', async (req, res) => {
    try {
      const user = await requireUser(req, res)
      if (!user || !(await requireAdmin(user, res))) return
      const promotions = await rpc('saas_admin_promo_list', { p_actor: user.id })
      if (!Array.isArray(promotions)) return res.status(403).json({ code: 'ADMIN_REQUIRED' })
      return res.json({ promotions })
    } catch { return res.status(503).json({ code: 'PROMOTIONS_UNAVAILABLE' }) }
  })

  router.post('/api/saas/admin/promotions', async (req, res) => {
    try {
      const user = await requireUser(req, res)
      if (!user || !(await requireAdmin(user, res))) return
      const body = req.body || {}
      const allowed = ['code','discountKind','discountValue','plans','periods','expiresAt','maxRedemptions','perUserLimit','duration','durationMonths']
      if (Object.keys(body).some((key) => !allowed.includes(key)) ||
          (body.code != null && !promoCodePattern.test(String(body.code).trim().toUpperCase())) ||
          !['percent','fixed'].includes(body.discountKind) || !Number.isSafeInteger(body.discountValue) || body.discountValue <= 0 ||
          !Array.isArray(body.plans) || !body.plans.length || body.plans.some((p) => !['base','pro'].includes(p)) ||
          !Array.isArray(body.periods) || !body.periods.length || body.periods.some((p) => !['monthly','annual'].includes(p)) ||
          (body.expiresAt != null && (!Number.isFinite(Date.parse(body.expiresAt)) || Date.parse(body.expiresAt) <= Date.now())) ||
          (body.maxRedemptions != null && (!Number.isSafeInteger(body.maxRedemptions) || body.maxRedemptions < 1)) ||
          !Number.isSafeInteger(body.perUserLimit) || body.perUserLimit < 1 || body.perUserLimit > 100 ||
          !['once','repeating','forever'].includes(body.duration) ||
          (body.duration === 'repeating' ? (!Number.isSafeInteger(body.durationMonths) || body.durationMonths < 1 || body.durationMonths > 36) : body.durationMonths != null)) {
        return res.status(400).json({ code: 'INVALID_PROMOTION' })
      }
      if (body.discountKind === 'percent' && body.discountValue > 100) return res.status(400).json({ code: 'INVALID_PROMOTION' })
      if (body.discountKind === 'fixed' && body.plans.some((plan) => body.periods.some((period) => body.discountValue >= planCents[plan][period]))) {
        return res.status(400).json({ code: 'DISCOUNT_EXCEEDS_PRICE' })
      }
      const result = await rpc('saas_admin_promo_create', {
        p_actor: user.id, p_code: (body.code || safeCode()).trim().toUpperCase(),
        p_discount_kind: body.discountKind, p_discount_value: body.discountValue,
        p_plans: [...new Set(body.plans.map((plan) => plan === 'pro' ? 'ai' : plan))],
        p_periods: [...new Set(body.periods)], p_expires: body.expiresAt || null,
        p_max: body.maxRedemptions ?? null, p_per_user: body.perUserLimit,
        p_duration: body.duration, p_duration_months: body.durationMonths ?? null,
      })
      if (result?.result !== 'created') return res.status(statusFor(result?.result)).json({ code: result?.result || 'PROMOTION_UNAVAILABLE' })
      return res.status(201).json(result)
    } catch { return res.status(503).json({ code: 'PROMOTIONS_UNAVAILABLE' }) }
  })

  router.get('/api/saas/admin/promotions/:id/redemptions', async (req, res) => {
    try {
      const user = await requireUser(req, res)
      if (!user || !(await requireAdmin(user, res))) return
      if (!uuid.test(req.params.id)) return res.status(400).json({ code: 'INVALID_PROMOTION' })
      const redemptions = await rpc('saas_admin_promo_redemptions', { p_actor: user.id, p_promo: req.params.id })
      if (redemptions === null) return res.status(404).json({ code: 'PROMOTION_NOT_FOUND' })
      return res.json({ redemptions })
    } catch { return res.status(503).json({ code: 'PROMOTIONS_UNAVAILABLE' }) }
  })

  router.patch('/api/saas/admin/promotions/:id/status', async (req, res) => {
    try {
      const user = await requireUser(req, res)
      if (!user || !(await requireAdmin(user, res))) return
      if (!uuid.test(req.params.id) || !['active','disabled','revoked'].includes(req.body?.status) || Object.keys(req.body || {}).length !== 1) {
        return res.status(400).json({ code: 'INVALID_PROMOTION_STATUS' })
      }
      const result = await rpc('saas_admin_promo_set_status', { p_actor: user.id, p_promo: req.params.id, p_status: req.body.status })
      if (result !== 'ok') return res.status(statusFor(result)).json({ code: result || 'PROMOTION_UNAVAILABLE' })
      return res.json({ result })
    } catch { return res.status(503).json({ code: 'PROMOTIONS_UNAVAILABLE' }) }
  })

  router.get('/api/saas/admin/referrals/reward-config', async (req, res) => {
    try {
      const user = await requireUser(req, res)
      if (!user || !(await requireAdmin(user, res))) return
      const config = await rpc('saas_admin_referral_config_read_w21', { p_actor: user.id })
      if (!config) return res.status(403).json({ code: 'ADMIN_REQUIRED' })
      return res.json({ config: { ...config, plans: config.plans?.map((plan) => plan === 'ai' ? 'pro' : plan) } })
    } catch { return res.status(503).json({ code: 'REFERRAL_CONFIG_UNAVAILABLE' }) }
  })

  return router
}

module.exports = { createSaasGrowthRouter, safeCode, sha256 }
