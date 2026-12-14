const express = require('express')
const verificaUtente = require('../middleware/auth')
const { supabase } = require('../config')
const { requireEntitlement } = require('../utils/saasEntitlement')
const { createBillingCheckout } = require('../utils/stripeBillingCheckout')
const { createBillingStore } = require('../utils/stripeBillingStore')
const { getUpcomingPlanChange } = require('../utils/stripeBillingSchedule')

const router = express.Router()
const legal = {
  terms: { version: 'local-terms-02.2-v1', text: 'Condizioni di collaudo. La prova dura 14 giorni e non comporta addebiti. Usa solo dati sintetici.' },
  privacy: { version: 'local-privacy-02.2-v1', text: 'Informativa di collaudo. Usa un account sintetico. Il servizio locale registra la versione accettata e il momento di attivazione.' },
}

async function loadEntitlement(accountId) {
  const { data, error } = await supabase.rpc('saas_effective_access', { p_account: accountId }).single()
  if (error || !data?.profile_exists) throw new Error('Entitlement unavailable')
  const remaining = Date.parse(data.access_ends_at) - Date.parse(data.server_now)
  if (data.can_write && (!Number.isFinite(remaining) || remaining <= 0)) throw new Error('Entitlement unavailable')
  return {
    status: data.status, plan: data.plan, source: data.source,
    write: data.can_write, ai: data.can_ai, conflictingContracts: data.conflicting_contracts,
    trialEndsAt: data.trial_ends_at, accessEndsAt: data.access_ends_at,
    remainingMs: data.can_write ? remaining : null,
  }
}

function guard(capability) {
  return requireEntitlement({ verifyUser: verificaUtente, loadEntitlement, capability })
}

function unavailable(res) {
  return res.status(503).json({ code: 'ENTITLEMENT_UNAVAILABLE', status: 'unknown' })
}

async function sendEntitlement(res, accountId) {
  const result = await loadEntitlement(accountId)
  if (result.status === 'unknown') return unavailable(res)
  const schedule = await loadLocalStripeSchedule(accountId, result.plan)
  return res.json({ ...result, ...schedule, legal })
}

async function loadLocalStripeSchedule(accountId, currentPlan) {
  const notChecked = { scheduledChange: null, scheduledChangeStatus: 'not_checked' }
  if (process.env.PC_ENVIRONMENT !== 'local-test' || process.env.PC_ENABLE_LOCAL_SAAS !== 'true' ||
      process.env.PC_BILLING_PROVIDER !== 'stripe-test' ||
      !/^sk_test_[A-Za-z0-9]+$/.test(process.env.STRIPE_BILLING_TEST_SECRET_KEY || '') ||
      !['base', 'ai'].includes(currentPlan)) return notChecked

  try {
    const { data: contracts, error } = await supabase.rpc('saas_billing_contract_for_account', { p_account: accountId })
    if (error || !Array.isArray(contracts) || contracts.length !== 1 || contracts[0].plan !== currentPlan) {
      return { scheduledChange: null, scheduledChangeStatus: 'unavailable' }
    }

    const store = createBillingStore(supabase)
    const customerId = await store.customerForAccount(accountId)
    if (!customerId) return { scheduledChange: null, scheduledChangeStatus: 'unavailable' }

    const Stripe = require('stripe')
    const stripe = new Stripe(process.env.STRIPE_BILLING_TEST_SECRET_KEY, { timeout: 10000, maxNetworkRetries: 0 })
    const customer = await stripe.customers.retrieve(customerId)
    const customerOwner = customer.metadata?.previcloud_account_id ?? customer.metadata?.pc_local_account
    if (customer.deleted || customer.livemode !== false || customerOwner !== accountId) {
      return { scheduledChange: null, scheduledChangeStatus: 'unavailable' }
    }

    const subscription = await stripe.subscriptions.retrieve(contracts[0].external_id)
    if (subscription.livemode !== false || subscription.customer !== customerId || subscription.status !== 'active') {
      return { scheduledChange: null, scheduledChangeStatus: 'unavailable' }
    }
    const prices = {
      base: process.env.STRIPE_BILLING_BASE_PRICE_ID,
      ai: process.env.STRIPE_BILLING_AI_PRICE_ID,
    }
    if (subscription.items?.data?.length !== 1 || subscription.items.data[0].price?.id !== prices[currentPlan]) {
      return { scheduledChange: null, scheduledChangeStatus: 'unavailable' }
    }
    const scheduleId = typeof subscription.schedule === 'string' ? subscription.schedule : subscription.schedule?.id
    if (!scheduleId) return { scheduledChange: null, scheduledChangeStatus: 'verified' }

    const schedule = await stripe.subscriptionSchedules.retrieve(scheduleId)
    if (schedule.livemode === true || schedule.subscription !== subscription.id) {
      return { scheduledChange: null, scheduledChangeStatus: 'unavailable' }
    }
    const scheduledChange = getUpcomingPlanChange({ schedule, subscriptionId: subscription.id, currentPlan, prices })
    return { scheduledChange, scheduledChangeStatus: 'verified' }
  } catch {
    return { scheduledChange: null, scheduledChangeStatus: 'unavailable' }
  }
}

router.use('/api/saas', (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  next()
})

router.get('/api/saas/entitlement', async (req, res) => {
  try {
    const user = await verificaUtente(req, res)
    if (user) await sendEntitlement(res, user.id)
  } catch {
    unavailable(res)
  }
})

router.post('/api/saas/trial', async (req, res) => {
  try {
    const user = await verificaUtente(req, res)
    if (!user) return
    const { termsVersion, privacyVersion, professionalUseVersion, acceptTerms, acceptPrivacy, acceptProfessionalUse } = req.body || {}
    if (termsVersion !== legal.terms.version || privacyVersion !== legal.privacy.version ||
        professionalUseVersion !== legal.professionalUse.version || acceptTerms !== true || acceptPrivacy !== true ||
        acceptProfessionalUse !== true) {
      return res.status(400).json({ code: 'LEGAL_ACCEPTANCE_REQUIRED' })
    }
    const { data, error } = await supabase.rpc('saas_accept_b2b_and_start_trial', {
      p_account_id: user.id, p_terms: termsVersion, p_privacy: privacyVersion,
      p_professional_version: professionalUseVersion,
    })
    if (data === 'unverified') return res.status(403).json({ code: 'ACCOUNT_NOT_VERIFIED' })
    if (data === 'professional_declaration_version_mismatch') return res.status(409).json({ code: 'PROFESSIONAL_DECLARATION_VERSION_CHANGED' })
    if (error || data !== 'ok') return unavailable(res)
    return await sendEntitlement(res, user.id)
  } catch {
    return unavailable(res)
  }
})

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const isUuid = (value) => typeof value === 'string' && uuid.test(value)
const adminStatuses = { forbidden: 403, not_found: 404, invalid: 400, conflict: 409 }

function billingClient() {
  if (process.env.PC_ENVIRONMENT !== 'local-test' || process.env.PC_ENABLE_LOCAL_SAAS !== 'true') return null
  let stripe
  let prices
  if (process.env.PC_BILLING_PROVIDER === 'mock') {
    stripe = require('../utils/stripeBillingMock').createBillingMock(process.env)
    prices = { base: 'price_mockbase', ai: 'price_mockai' }
  } else if (process.env.PC_BILLING_PROVIDER === 'stripe-test' &&
      /^sk_test_[A-Za-z0-9]+$/.test(process.env.STRIPE_BILLING_TEST_SECRET_KEY || '')) {
    stripe = new (require('stripe'))(process.env.STRIPE_BILLING_TEST_SECRET_KEY, { timeout: 15000, maxNetworkRetries: 1 })
    prices = { base: process.env.STRIPE_BILLING_BASE_PRICE_ID, ai: process.env.STRIPE_BILLING_AI_PRICE_ID }
  } else return null
  return createBillingCheckout({ stripe, store: createBillingStore(supabase), prices, returnOrigin: process.env.PC_BILLING_RETURN_ORIGIN })
}

router.post('/api/saas/billing/checkout', async (req, res) => {
  try {
    const user = await verificaUtente(req, res)
    if (!user) return
    const body = req.body || {}
    if (Object.keys(body).some((key) => !['plan', 'operationId'].includes(key)) ||
        !['base', 'ai'].includes(body.plan) || !isUuid(body.operationId)) {
      return res.status(400).json({ code: 'INVALID_CHECKOUT' })
    }
    const billing = billingClient()
    if (!billing) return res.status(503).json({ code: 'BILLING_UNAVAILABLE' })
    const result = await billing.checkout(user.id, body.plan, body.operationId)
    return res.json({ ...result, simulated: process.env.PC_BILLING_PROVIDER === 'mock' })
  } catch (error) {
    if (['busy', 'conflict', 'checkout_exists', 'active_contract', 'reconciliation_required'].includes(error.code)) {
      return res.status(409).json({ code: error.code })
    }
    return res.status(503).json({ code: 'BILLING_UNAVAILABLE' })
  }
})

router.post('/api/saas/billing/portal', async (req, res) => {
  try {
    const user = await verificaUtente(req, res)
    if (!user) return
    if (Object.keys(req.body || {}).length) return res.status(400).json({ code: 'INVALID_PORTAL_REQUEST' })
    const billing = billingClient()
    if (!billing) return res.status(503).json({ code: 'BILLING_UNAVAILABLE' })
    return res.json({ ...await billing.portal(user.id), simulated: process.env.PC_BILLING_PROVIDER === 'mock' })
  } catch {
    return res.status(503).json({ code: 'BILLING_UNAVAILABLE' })
  }
})

router.get('/api/saas/admin/accounts/:id', async (req, res) => {
  try {
    const user = await verificaUtente(req, res)
    if (!user) return
    if (!isUuid(req.params.id)) return res.status(400).json({ code: 'INVALID_ACCOUNT' })
    const { data, error } = await supabase.rpc('saas_admin_inspect', { p_actor: user.id, p_account: req.params.id })
    if (error || !data) return unavailable(res)
    if (data.result !== 'ok') return res.status(adminStatuses[data.result] ?? 503).json({ code: data.result })
    return res.json(data)
  } catch {
    return unavailable(res)
  }
})

router.post('/api/saas/admin/accounts/:id/grants', async (req, res) => {
  try {
    const user = await verificaUtente(req, res)
    if (!user) return
    const { operationId, action, reason, plan, kind, endsAt, grantId } = req.body || {}
    if (!isUuid(req.params.id) || !isUuid(operationId) || typeof reason !== 'string' ||
        !['grant', 'revoke'].includes(action) ||
        (action === 'grant' && (!['base', 'ai'].includes(plan) || !['manual', 'promotion', 'extension'].includes(kind) ||
          typeof endsAt !== 'string' || !Number.isFinite(Date.parse(endsAt)))) ||
        (action === 'revoke' && !isUuid(grantId))) {
      return res.status(400).json({ code: 'INVALID_GRANT_REQUEST' })
    }
    const { data, error } = await supabase.rpc('saas_admin_change', {
      p_actor: user.id, p_account: req.params.id, p_operation: operationId, p_action: action, p_reason: reason,
      ...(action === 'grant' ? { p_plan: plan, p_kind: kind, p_ends_at: endsAt } : { p_grant: grantId }),
    })
    if (error || !data) return unavailable(res)
    if (data !== 'ok' && data !== 'duplicate') return res.status(adminStatuses[data] ?? 503).json({ code: data })
    return res.json({ result: data })
  } catch {
    return unavailable(res)
  }
})

module.exports = { router, guard }
