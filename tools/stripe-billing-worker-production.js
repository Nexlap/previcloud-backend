#!/usr/bin/env node
// Explicit production worker entry point. Never run this locally against live
// services; it is intended only for a separately reviewed production runtime.
const { createClient } = require('@supabase/supabase-js')
const Stripe = require('stripe')
const { processOneBillingEvent } = require('../server/utils/stripeBillingWorker')

const EXPECTED_PROJECT = 'xzvvsdnuurzsocsmrghi'
function assertProductionWorkerTarget(env = process.env) {
  if (env.PC_ENVIRONMENT !== 'production' || env.PC_ENABLE_PRODUCTION_SAAS !== 'true' ||
      env.PC_ENABLE_PRODUCTION_STRIPE_BILLING !== 'true' || env.PC_BILLING_PROVIDER !== 'stripe-live') {
    throw new Error('Production Billing worker is disabled')
  }
  let url
  try { url = new URL(env.SUPABASE_URL) } catch { throw new Error('Production Supabase target unavailable') }
  if (url.protocol !== 'https:' || url.hostname !== `${EXPECTED_PROJECT}.supabase.co` ||
      !/^sk_live_[A-Za-z0-9]+$/.test(env.STRIPE_BILLING_SECRET_KEY || '') || !env.SUPABASE_SERVICE_KEY) {
    throw new Error('Production Billing worker target rejected')
  }
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

async function main() {
  assertProductionWorkerTarget()
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const stripe = new Stripe(process.env.STRIPE_BILLING_SECRET_KEY, { timeout: 15000, maxNetworkRetries: 1 })
  const provider = {
    retrieveEvent: (id) => stripe.events.retrieve(id),
    retrieveSubscription: (id) => stripe.subscriptions.retrieve(id, { expand: ['items.data.price'] }),
    retrieveInvoice: (id) => stripe.invoices.retrieve(id, { expand: ['lines.data.price'] }),
  }
  let stopping = false
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopping = true })
  const once = process.argv.includes('--once')
  let idleMs = 1000
  do {
    const outcome = await processOneBillingEvent({ supabase, provider, mode: 'live' })
    if (outcome === 'idle') {
      if (once) { console.log('Billing worker idle'); break }
      await sleep(idleMs)
      idleMs = Math.min(30000, idleMs * 2)
    } else {
      console.log(`Billing event processed: ${outcome}`)
      idleMs = 1000
      if (once || stopping) break
    }
  } while (!stopping)
  await supabase.auth.signOut().catch(() => {})
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Production Billing worker stopped: ${error.message}`)
    process.exitCode = 1
  })
}

module.exports = { assertProductionWorkerTarget }
