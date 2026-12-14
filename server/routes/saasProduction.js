const express = require('express')
const Stripe = require('stripe')
const verificaUtente = require('../middleware/auth')
const { supabase } = require('../config')
const { createProductionBilling, safeOrigin } = require('../utils/stripeBillingProduction')
const { createProductionTestBilling } = require('../utils/stripeBillingProductionTest')
const { readBillingTestConfig } = require('../utils/stripeBillingTest')
const { requireEntitlement } = require('../utils/saasEntitlement')
const { mountSaasBillingCheckout } = require('./saasBillingCheckout')

const professionalUseText = 'Dichiaro che utilizzo PreviCloud esclusivamente per finalità inerenti alla mia attività professionale, imprenditoriale, commerciale o artigianale e che non lo utilizzo per scopi personali o estranei a tale attività.'

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
function enabled(env = process.env) {
  let validReturnOrigin = false
  try { safeOrigin(env.PC_BILLING_RETURN_ORIGIN); validReturnOrigin = true } catch {}
  return env.PC_ENVIRONMENT === 'production' && env.PC_ENABLE_PRODUCTION_SAAS === 'true' &&
    env.PC_ENABLE_PRODUCTION_STRIPE_BILLING === 'true' && env.PC_BILLING_PROVIDER === 'stripe-live' &&
    /^sk_live_[A-Za-z0-9]+$/.test(env.STRIPE_BILLING_SECRET_KEY || '') &&
    /^whsec_[A-Za-z0-9]+$/.test(env.STRIPE_BILLING_WEBHOOK_SECRET || '') &&
    /^bpc_[A-Za-z0-9]+$/.test(env.STRIPE_BILLING_PORTAL_CONFIGURATION_ID || '') && validReturnOrigin
}

function productionTestBillingConfig(env = process.env) {
  if (env.PC_ENVIRONMENT !== 'production' || env.PC_ENABLE_PRODUCTION_SAAS !== 'true' ||
      env.PC_ENABLE_PRODUCTION_BILLING_TEST !== 'true' || env.PC_BILLING_PROVIDER !== 'stripe-test') return null
  try {
    safeOrigin(env.PC_BILLING_RETURN_ORIGIN)
    return readBillingTestConfig(env, { allowProduction: true })
  } catch { return null }
}

function createSaasProductionRouter({ db = supabase, verifyUser = verificaUtente, billing = null, env = process.env } = {}) {
  const router = express.Router()
  router.use('/api/saas', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next() })

  async function activeLegal() {
    const [{ data: legalData, error: legalError }, { data: professionalData, error: professionalError }] = await Promise.all([
      db.rpc('saas_active_legal_version'), db.rpc('saas_active_professional_use_declaration'),
    ])
    if (legalError || professionalError) throw new Error('Legal version unavailable')
    const legal = Array.isArray(legalData) ? legalData[0] || null : legalData || null
    const professional = Array.isArray(professionalData) ? professionalData[0] || null : professionalData || null
    return legal && professional ? { ...legal, professional_use_version: professional.version,
      professional_use_text: professional.statement } : null
  }
  async function entitlement(accountId) {
    const { data, error } = await db.rpc('saas_effective_access', { p_account: accountId }).single()
    if (error || !data?.profile_exists) throw new Error('Entitlement unavailable')
    return {
      status: data.status, plan: data.plan, source: data.source,
      write: data.can_write === true, ai: data.can_ai === true,
      billingTestAllowed: !!testBillingConfig?.productionTest && testBillingConfig.accountIds.includes(accountId),
      conflictingContracts: data.conflicting_contracts,
      trialEndsAt: data.trial_ends_at, accessEndsAt: data.access_ends_at,
    }
  }
  const strictGuard = (capability) => requireEntitlement({ verifyUser, loadEntitlement: entitlement, capability })
  const gateEnabled = env.PC_ENABLE_PRODUCTION_SAAS_GATES === 'true'
  const gateAccounts = gateEnabled ? (env.PC_SAAS_GATE_ACCOUNT_IDS || '').split(',').map((id) => id.trim()).filter(Boolean) : []
  if (gateEnabled && (!gateAccounts.length || gateAccounts.some((id) => !uuid.test(id)))) {
    throw new Error('Production SaaS gates require an explicit UUID account cohort')
  }
  const gate = (capability) => {
    const enforce = strictGuard(capability)
    return async (req, res, next) => {
      if (!gateEnabled) return next()
      try {
        const user = await verifyUser(req, res)
        if (!user) return
        if (!gateAccounts.includes(user.id)) return next()
        return enforce(req, res, next)
      } catch { return res.status(503).json({ code: 'ENTITLEMENT_UNAVAILABLE' }) }
    }
  }
  const testBillingConfig = productionTestBillingConfig(env)
  const verifyBillingUser = testBillingConfig?.productionTest
    ? async (req, res) => {
      const user = await verifyUser(req, res)
      if (!user) return null
      if (!testBillingConfig.accountIds.includes(user.id)) {
        res.status(403).json({ code: 'BILLING_TEST_ACCOUNT_NOT_ALLOWED' })
        return null
      }
      return user
    }
    : verifyUser
  router.get('/api/saas/legal', async (_req, res) => {
    try {
      const legal = await activeLegal()
      if (!legal?.terms_version || !legal?.privacy_version || !legal?.terms_url || !legal?.privacy_url ||
          !legal.professional_use_version || legal.professional_use_text !== professionalUseText) {
        return res.status(503).json({ code: 'LEGAL_VERSION_UNAVAILABLE' })
      }
      return res.json({ termsVersion: legal.terms_version, privacyVersion: legal.privacy_version,
        termsUrl: legal.terms_url, privacyUrl: legal.privacy_url,
        termsSha256: legal.terms_sha256, privacySha256: legal.privacy_sha256,
        professionalUseVersion: legal.professional_use_version, professionalUseText: legal.professional_use_text })
    } catch { return res.status(503).json({ code: 'LEGAL_VERSION_UNAVAILABLE' }) }
  })
  router.get('/api/saas/entitlement', async (req, res) => {
    try {
      const user = await verifyUser(req, res)
      if (!user) return
      const [access, legal] = await Promise.all([entitlement(user.id), activeLegal().catch(() => null)])
      return res.json({ ...access, legal: legal ? {
        termsVersion: legal.terms_version, privacyVersion: legal.privacy_version,
        termsUrl: legal.terms_url, privacyUrl: legal.privacy_url,
        termsSha256: legal.terms_sha256, privacySha256: legal.privacy_sha256,
        professionalUseVersion: legal.professional_use_version, professionalUseText: legal.professional_use_text,
      } : null })
    } catch { return res.status(503).json({ code: 'ENTITLEMENT_UNAVAILABLE', status: 'unknown' }) }
  })
  router.post('/api/saas/trial', async (req, res) => {
    try {
      const user = await verifyUser(req, res)
      if (!user) return
      const legal = await activeLegal()
      const body = req.body || {}
      if (!legal || body.termsVersion !== legal.terms_version || body.privacyVersion !== legal.privacy_version ||
          body.professionalUseVersion !== legal.professional_use_version || body.acceptTerms !== true ||
          body.acceptPrivacy !== true || body.acceptProfessionalUse !== true) {
        return res.status(400).json({ code: 'LEGAL_ACCEPTANCE_REQUIRED' })
      }
      const { data, error } = await db.rpc('saas_accept_b2b_and_start_trial', {
        p_account_id: user.id, p_terms: legal.terms_version, p_privacy: legal.privacy_version,
        p_professional_version: legal.professional_use_version,
      })
      if (data === 'unverified') return res.status(403).json({ code: 'ACCOUNT_NOT_VERIFIED' })
      if (data === 'legal_version_mismatch') return res.status(409).json({ code: 'LEGAL_VERSION_CHANGED' })
      if (data === 'professional_declaration_version_mismatch') return res.status(409).json({ code: 'PROFESSIONAL_DECLARATION_VERSION_CHANGED' })
      if (data === 'already_subscribed') return res.status(409).json({ code: 'ACTIVE_SUBSCRIPTION_EXISTS' })
      if (error || data !== 'ok') return res.status(503).json({ code: 'TRIAL_UNAVAILABLE' })
      return res.json(await entitlement(user.id))
    } catch { return res.status(503).json({ code: 'TRIAL_UNAVAILABLE' }) }
  })
  const billingService = billing || (() => {
    if (enabled(env)) {
      const stripe = new Stripe(env.STRIPE_BILLING_SECRET_KEY, { timeout: 15000, maxNetworkRetries: 1 })
      return createProductionBilling({ stripe, supabase: db, returnOrigin: env.PC_BILLING_RETURN_ORIGIN,
        portalConfigurationId: env.STRIPE_BILLING_PORTAL_CONFIGURATION_ID })
    }
    if (!testBillingConfig) return null
    const stripe = new Stripe(testBillingConfig.key, { timeout: 15000, maxNetworkRetries: 1 })
    return createProductionTestBilling({ stripe, supabase: db, returnOrigin: env.PC_BILLING_RETURN_ORIGIN,
      prices: testBillingConfig.prices, portalConfigurationId: testBillingConfig.portalConfigurationId })
  })()
  mountSaasBillingCheckout(router, { verifyUser: verifyBillingUser, billingService })
  router.post('/api/saas/billing/portal', async (req, res) => {
    try {
      const user = await verifyBillingUser(req, res)
      if (!user) return
      if (Object.keys(req.body || {}).length) return res.status(400).json({ code: 'INVALID_PORTAL_REQUEST' })
      if (!billingService) return res.status(503).json({ code: 'BILLING_UNAVAILABLE' })
      return res.json(await billingService.portal(user.id))
    } catch { return res.status(503).json({ code: 'BILLING_UNAVAILABLE' }) }
  })
  return { router, guard: gate }
}

module.exports = { createSaasProductionRouter, enabled, productionTestBillingConfig }
