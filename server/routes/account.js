'use strict'

const express = require('express')
const rateLimit = require('express-rate-limit')
const Stripe = require('stripe')
const router = express.Router()
const { supabase } = require('../config')
const verificaUtente = require('../middleware/auth')
const { asyncRoute } = require('../utils/http')
const { createAccountDeletionWorkflow } = require('../utils/accountDeletionWorkflow')

const eliminaAccountLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  message: { error: 'Troppe richieste di eliminazione account. Riprova tra un\'ora.' },
  standardHeaders: true,
  legacyHeaders: false,
})

function stripeClientForDeletion() {
  const key = process.env.STRIPE_BILLING_SECRET_KEY
  if (!/^sk_(live|test)_[A-Za-z0-9]+$/.test(key || '')) return null
  return new Stripe(key, { maxNetworkRetries: 2, timeout: 15000 })
}

const deletionWorkflow = createAccountDeletionWorkflow({
  db: supabase,
  stripe: stripeClientForDeletion(),
  storage: supabase.storage,
  auth: supabase.auth,
  // Cancellation is intentionally blocked until an owner resolves the request.
  stripeCancellationPolicy: null,
})

router.post('/api/elimina-account', eliminaAccountLimit, express.json(), asyncRoute(async (req, res) => {
  const user = await verificaUtente(req, res)
  if (!user) return
  if (req.body?.confirm !== 'ELIMINA') {
    return res.status(400).json({ error: 'Conferma richiesta: invia { "confirm": "ELIMINA" }' })
  }

  const request = await deletionWorkflow.request(user.id)
  if (request.status === 'blocked') {
    return res.status(409).json({
      success: false,
      requestId: request.requestId,
      code: 'stripe_cancellation_policy_required',
      error: 'Richiesta registrata e in attesa di una decisione sulla cancellazione Stripe. Non sono stati rimossi i dati dell’account.',
    })
  }
  const result = await deletionWorkflow.processRequest(request.requestId)
  if (result.status === 'complete') {
    return res.json({ success: true, requestId: request.requestId, status: 'complete' })
  }
  if (result.status === 'blocked') {
    return res.status(409).json({
      success: false,
      requestId: request.requestId,
      code: result.code,
      error: 'Richiesta registrata. La cancellazione resta in attesa di una verifica manuale dell’abbonamento Stripe; nessun completamento è stato dichiarato.',
    })
  }
  return res.status(503).json({
    success: false,
    requestId: request.requestId,
    code: 'deletion_retry_scheduled',
    error: 'Richiesta registrata e messa in retry. Il completamento non è ancora confermato; puoi ricontrollare più tardi.',
  })
}))

module.exports = router
