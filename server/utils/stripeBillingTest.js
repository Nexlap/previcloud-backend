const Stripe = require('stripe')
const crypto = require('node:crypto')
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function readBillingTestConfig(env, { allowProduction = false } = {}) {
  const localTest = env.PC_ENVIRONMENT === 'local-test' && env.PC_ENABLE_LOCAL_SAAS === 'true'
  const productionTest = allowProduction && env.PC_ENVIRONMENT === 'production' &&
    env.PC_ENABLE_PRODUCTION_SAAS === 'true' && env.PC_ENABLE_PRODUCTION_BILLING_TEST === 'true' &&
    env.PC_BILLING_PROVIDER === 'stripe-test' && env.PC_ENABLE_PRODUCTION_STRIPE_BILLING !== 'true'
  if (!localTest && !productionTest) throw new Error('Stripe Billing test environment is disabled')
  if (productionTest && (env.STRIPE_BILLING_SECRET_KEY || env.STRIPE_BILLING_WEBHOOK_SECRET)) {
    throw new Error('Test Billing cannot share Live Billing credentials')
  }
  if (productionTest && !/^bpc_[A-Za-z0-9]+$/.test(env.STRIPE_BILLING_TEST_PORTAL_CONFIGURATION_ID || '')) {
    throw new Error('Stripe Test Billing requires a dedicated Portal configuration ID')
  }
  if (!/^sk_test_[A-Za-z0-9]+$/.test(env.STRIPE_BILLING_TEST_SECRET_KEY || '')) {
    throw new Error('Stripe Billing requires a test secret key')
  }
  if (!/^whsec_[A-Za-z0-9]+$/.test(env.STRIPE_BILLING_TEST_WEBHOOK_SECRET || '')) {
    throw new Error('Stripe Billing requires a test webhook secret')
  }
  const accountIds = productionTest
    ? [...new Set((env.PC_BILLING_TEST_ACCOUNT_IDS || '').split(',').map((id) => id.trim()).filter(Boolean))]
    : []
  if (productionTest && (!accountIds.length || accountIds.some((id) => !uuid.test(id)))) {
    throw new Error('Production Stripe Billing Test requires an explicit UUID account allowlist')
  }
  const baseAnnualPrice = env.STRIPE_BILLING_TEST_BASE_ANNUAL_PRICE_ID
  const baseYearlyPrice = env.STRIPE_BILLING_TEST_BASE_YEARLY_PRICE_ID
  const proAnnualPrice = env.STRIPE_BILLING_TEST_PRO_ANNUAL_PRICE_ID
  const proYearlyPrice = env.STRIPE_BILLING_TEST_PRO_YEARLY_PRICE_ID
  if ((baseAnnualPrice && baseYearlyPrice && baseAnnualPrice !== baseYearlyPrice) ||
      (proAnnualPrice && proYearlyPrice && proAnnualPrice !== proYearlyPrice)) {
    throw new Error('Conflicting annual and yearly Stripe Test Price IDs')
  }
  const prices = {
    base_monthly: productionTest ? env.STRIPE_BILLING_TEST_BASE_MONTHLY_PRICE_ID
      : env.STRIPE_BILLING_TEST_BASE_MONTHLY_PRICE_ID || env.STRIPE_BILLING_BASE_PRICE_ID,
    ai_monthly: productionTest ? env.STRIPE_BILLING_TEST_PRO_MONTHLY_PRICE_ID
      : env.STRIPE_BILLING_TEST_PRO_MONTHLY_PRICE_ID || env.STRIPE_BILLING_AI_PRICE_ID,
    base_annual: baseAnnualPrice || baseYearlyPrice,
    ai_annual: proAnnualPrice || proYearlyPrice,
  }
  if (!/^price_[A-Za-z0-9]+$/.test(prices.base_monthly || '') ||
      !/^price_[A-Za-z0-9]+$/.test(prices.ai_monthly || '') || prices.base_monthly === prices.ai_monthly ||
      (productionTest && (!/^price_[A-Za-z0-9]+$/.test(prices.base_annual || '') ||
        !/^price_[A-Za-z0-9]+$/.test(prices.ai_annual || '') || prices.base_annual === prices.ai_annual ||
        new Set(Object.values(prices)).size !== 4))) {
    throw new Error('Stripe Billing requires distinct Test Price IDs for each configured period')
  }
  return {
    key: env.STRIPE_BILLING_TEST_SECRET_KEY,
    webhookSecret: env.STRIPE_BILLING_TEST_WEBHOOK_SECRET,
    prices: productionTest
      ? { base: prices.base_monthly, ai: prices.ai_monthly, base_annual: prices.base_annual, ai_annual: prices.ai_annual }
      : { base: prices.base_monthly, ai: prices.ai_monthly },
    productionTest,
    accountIds,
    portalConfigurationId: productionTest ? env.STRIPE_BILLING_TEST_PORTAL_CONFIGURATION_ID : null,
  }
}

function createBillingTestWebhook(env = process.env, storeEvent = null, options = {}) {
  const config = readBillingTestConfig(env, options)
  const stripe = new Stripe(config.key)
  return async (req, res) => {
    let event
    let duplicate = false
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], config.webhookSecret)
    } catch {
      return res.status(400).json({ error: 'Invalid webhook signature' })
    }
    if (event.livemode !== false || event.account != null) return res.status(400).json({ error: 'Test platform events only' })
    if (!storeEvent) return res.status(503).json({ error: 'Billing event storage unavailable' })
    try {
      const payloadSha256 = crypto.createHash('sha256').update(req.body).digest()
      const stored = await storeEvent(event, payloadSha256)
      if (!['stored', 'duplicate'].includes(stored)) {
        return res.status(503).json({ error: 'Billing event storage unavailable' })
      }
      duplicate = stored === 'duplicate'
    } catch {
      return res.status(503).json({ error: 'Billing event storage unavailable' })
    }
    // A 2xx acknowledges only a durable, deduplicated inbox write. The worker
    // may process it later and can recover it after a process restart.
    return res.status(202).json({ received: true, duplicate })
  }
}

module.exports = { readBillingTestConfig, createBillingTestWebhook }
