const fs = require('node:fs')
const Stripe = require('stripe')
const { readBillingTestConfig } = require('./stripeBillingTest')

function createBillingProvider(env = process.env) {
  if (env.PC_ENVIRONMENT !== 'local-test') throw new Error('Billing worker is restricted to local-test')
  if (env.PC_BILLING_PROVIDER === 'mock') {
    const file = env.PC_BILLING_MOCK_FIXTURE_PATH
    if (!file) throw new Error('Mock provider fixture path is required')
    const fixture = JSON.parse(fs.readFileSync(file, 'utf8'))
    const retrieve = (collection, id) => {
      const value = fixture[collection]?.[id]
      if (!value) throw new Error('provider_unavailable')
      return value
    }
    return {
      prices: { base: 'price_mockbase', ai: 'price_mockai' },
      retrieveEvent: (id) => retrieve('events', id),
      retrieveSubscription: (id) => retrieve('subscriptions', id),
      retrieveInvoice: (id) => retrieve('invoices', id),
      retrieveCharge: (id) => retrieve('charges', id),
      retrieveDispute: (id) => retrieve('disputes', id),
    }
  }
  if (env.PC_BILLING_PROVIDER === 'stripe-test') {
    const config = readBillingTestConfig(env)
    const stripe = new Stripe(config.key, { timeout: 15000, maxNetworkRetries: 1 })
    // Pin invoice reads to the API representation expected by the paid-state
    // validator. Subscription/event reads stay on the account default API.
    const invoiceStripe = new Stripe(config.key, {
      apiVersion: '2024-10-28.acacia', timeout: 15000, maxNetworkRetries: 1,
    })
    return {
      prices: config.prices,
      retrieveEvent: (id) => stripe.events.retrieve(id),
      retrieveSubscription: (id) => stripe.subscriptions.retrieve(id, { expand: ['items.data.price'] }),
      retrieveInvoice: (id) => invoiceStripe.invoices.retrieve(id),
      retrieveCharge: (id) => stripe.charges.retrieve(id, { expand: ['invoice'] }),
      retrieveDispute: (id) => stripe.disputes.retrieve(id),
    }
  }
  throw new Error('Unsupported Billing provider for local worker')
}

module.exports = { createBillingProvider }
