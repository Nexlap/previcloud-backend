async function blockLocalAiWithoutEntitlement({ supabase, accountId, res, env = process.env }) {
  if (env.PC_ENVIRONMENT !== 'local-test' || env.PC_ENABLE_LOCAL_SAAS !== 'true') return false

  try {
    const { data, error } = await supabase.rpc('saas_effective_access', { p_account: accountId }).single()
    if (error || !data?.profile_exists || data.status === 'unknown') {
      res.status(503).json({ code: 'ENTITLEMENT_UNAVAILABLE' })
      return true
    }
    if (data.can_ai !== true) {
      res.status(403).json({ code: 'ENTITLEMENT_REQUIRED' })
      return true
    }
    return false
  } catch {
    res.status(503).json({ code: 'ENTITLEMENT_UNAVAILABLE' })
    return true
  }
}

module.exports = { blockLocalAiWithoutEntitlement }
