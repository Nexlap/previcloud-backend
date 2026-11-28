const Stripe = require('stripe')

function readBillingTestConfig(env) {
  if (env.PC_ENVIRONMENT !== 'local-test' || env.PC_ENABLE_LOCAL_SAAS !== 'true') {
    throw new Error('Stripe Billing test requires local-test SaaS')
  }
  if (!/^sk_test_[A-Za-z0-9]+$/.test(env.STRIPE_BILLING_TEST_SECRET_KEY || '')) {
    throw new Error('Stripe Billing requires a test secret key')
  }
  if (!/^whsec_[A-Za-z0-9]+$/.test(env.STRIPE_BILLING_TEST_WEBHOOK_SECRET || '')) {
    throw new Error('Stripe Billing requires a test webhook secret')
  }
  const base = env.STRIPE_BILLING_BASE_PRICE_ID
  const ai = env.STRIPE_BILLING_AI_PRICE_ID
  if (!/^price_[A-Za-z0-9]+$/.test(base || '') || !/^price_[A-Za-z0-9]+$/.test(ai || '') || base === ai) {
    throw new Error('Stripe Billing requires distinct test price identifiers')
  }
  return { key: env.STRIPE_BILLING_TEST_SECRET_KEY, webhookSecret: env.STRIPE_BILLING_TEST_WEBHOOK_SECRET, prices: { base, ai } }
}

function createBillingTestWebhook(env = process.env, storeEvent = null) {
  const config = readBillingTestConfig(env)
  const stripe = new Stripe(config.key)
  return async (req, res) => {
    let event
    let duplicate = false
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], config.webhookSecret)
    } catch {
      return res.status(400).json({ error: 'Invalid webhook signature' })
    }
    if (event.livemode !== false) return res.status(400).json({ error: 'Test events only' })
    if (!storeEvent) return res.status(503).json({ error: 'Billing event storage unavailable' })
    try {
      const stored = await storeEvent(event)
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
