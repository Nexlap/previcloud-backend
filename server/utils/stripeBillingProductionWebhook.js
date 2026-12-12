const crypto = require('node:crypto')

function createProductionBillingWebhook({ stripe, supabase, webhookSecret }) {
  if (!stripe || typeof webhookSecret !== 'string' || !/^whsec_[A-Za-z0-9]+$/.test(webhookSecret)) {
    throw new Error('Production Billing webhook configuration unavailable')
  }
  return async function productionBillingWebhook(req, res) {
    let event
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], webhookSecret)
    } catch {
      return res.status(400).json({ code: 'INVALID_WEBHOOK_SIGNATURE' })
    }
    if (event.livemode !== true || event.account != null || !/^evt_[A-Za-z0-9]+$/.test(event.id || '') ||
        typeof event.type !== 'string' || !Number.isSafeInteger(event.created) || event.created <= 0 || !Buffer.isBuffer(req.body)) {
      return res.status(400).json({ code: 'INVALID_BILLING_EVENT' })
    }
    const digest = crypto.createHash('sha256').update(req.body).digest()
    try {
      const { data, error } = await supabase.rpc('saas_billing_store_event', {
        p_id: event.id, p_type: event.type, p_created: event.created, p_payload_sha256: `\\x${digest.toString('hex')}`,
      })
      if (error) return res.status(503).json({ code: 'BILLING_INBOX_UNAVAILABLE' })
      if (data === 'conflict') return res.status(409).json({ code: 'BILLING_EVENT_CONFLICT' })
      if (!['stored', 'duplicate'].includes(data)) return res.status(400).json({ code: 'INVALID_BILLING_EVENT' })
      return res.status(202).json({ received: true, duplicate: data === 'duplicate' })
    } catch {
      return res.status(503).json({ code: 'BILLING_INBOX_UNAVAILABLE' })
    }
  }
}

module.exports = { createProductionBillingWebhook }
