const readOnly = (status) => ({ status, plan: null, write: false, ai: false })

// Inputs must come from the server database and verified provider projections.
function resolveEntitlement({ trial, subscription, now }) {
  if (!Number.isFinite(now)) return readOnly('unknown')
  if (subscription) {
    const { plan, status, paidThrough, firstPaidAt, graceStartedAt, graceEndsAt } = subscription
    if (status === 'past_due' || status === 'payment_grace') {
      const validGrace = ['base', 'ai'].includes(plan) && Number.isFinite(firstPaidAt) &&
        Number.isFinite(graceStartedAt) && Number.isFinite(graceEndsAt) &&
        graceEndsAt - graceStartedAt === 72 * 60 * 60 * 1000 &&
        now >= graceStartedAt && now < graceEndsAt
      if (validGrace) {
        return { status: 'payment_grace', plan, write: true, ai: false }
      }
      if (Number.isFinite(graceEndsAt) && now >= graceEndsAt) return readOnly('expired')
      return readOnly('past_due')
    }
    if (status === 'expired' || status === 'revoked') return readOnly(status)
    if (!['active', 'canceled'].includes(status) || !['base', 'ai'].includes(plan) ||
        !Number.isFinite(paidThrough)) return readOnly('unknown')
    if (now >= paidThrough) return readOnly('expired')
    return { status, plan, write: true, ai: plan === 'ai' }
  }
  if (!trial) return readOnly('inactive')
  if (!Number.isFinite(trial.startedAt) || !Number.isFinite(trial.endsAt) ||
      trial.endsAt - trial.startedAt !== 14 * 24 * 60 * 60 * 1000 ||
      now < trial.startedAt) return readOnly('unknown')
  if (now >= trial.endsAt) return readOnly('expired')
  return { status: 'trialing', plan: null, write: true, ai: true }
}

function requireEntitlement({ verifyUser, loadEntitlement, capability }) {
  if (!['write', 'ai'].includes(capability)) throw new TypeError('Invalid SaaS capability')
  return async (req, res, next) => {
    try {
      const user = await verifyUser(req, res)
      if (!user) return
      const entitlement = await loadEntitlement(user.id)
      if (!entitlement || entitlement.status === 'unknown') {
        return res.status(503).json({ code: 'ENTITLEMENT_UNAVAILABLE' })
      }
      if (entitlement[capability] !== true) {
        return res.status(403).json({ code: 'ENTITLEMENT_REQUIRED' })
      }
    } catch {
      return res.status(503).json({ code: 'ENTITLEMENT_UNAVAILABLE' })
    }
    return next()
  }
}

function createTrialStore(supabase) {
  return {
    async activate(accountId) {
      const { error } = await supabase.rpc('saas_start_trial', { p_account_id: accountId })
      if (error) throw new Error('Trial activation unavailable')
    },
    async read(accountId) {
      const { data, error } = await supabase.rpc('saas_read_trial', { p_account_id: accountId }).single()
      if (error || !data) throw new Error('Trial lookup unavailable')
      return {
        now: Date.parse(data.server_now),
        trial: data.started_at === null && data.ends_at === null ? null : {
          startedAt: Date.parse(data.started_at),
          endsAt: Date.parse(data.ends_at),
        },
      }
    },
  }
}

module.exports = { resolveEntitlement, requireEntitlement, createTrialStore }
