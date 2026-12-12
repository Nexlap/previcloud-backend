'use strict'

require('dotenv').config()
const Stripe = require('stripe')
const { supabase } = require('../server/config')
const { createAccountDeletionWorkflow } = require('../server/utils/accountDeletionWorkflow')

async function main() {
  if (process.env.PC_ENABLE_ACCOUNT_DELETION_WORKER !== 'true') {
    throw new Error('Account deletion worker disabled; set PC_ENABLE_ACCOUNT_DELETION_WORKER=true only for an approved runtime')
  }
  const stripeKey = process.env.STRIPE_BILLING_SECRET_KEY
  const stripe = /^sk_(live|test)_[A-Za-z0-9]+$/.test(stripeKey || '')
    ? new Stripe(stripeKey, { maxNetworkRetries: 2, timeout: 15000 })
    : null
  const workflow = createAccountDeletionWorkflow({
    db: supabase, stripe, storage: supabase.storage, auth: supabase.auth,
    stripeCancellationPolicy: null,
  })
  const max = Math.min(20, Math.max(1, Number(process.env.PC_ACCOUNT_DELETION_BATCH || 5)))
  for (let i = 0; i < max; i++) {
    const result = await workflow.processNext()
    console.log(JSON.stringify(result))
    if (result.status === 'idle') break
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
