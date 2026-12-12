const { supabase } = require('../config')
const verifiedUser = Symbol('verifiedUser')

async function verificaUtente(req, res) {
  if (req[verifiedUser]) return req[verifiedUser]
  const auth = req.headers.authorization
  if (!auth || !auth.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Non autorizzato' })
    return null
  }
  const token = auth.replace('Bearer ', '')
  const { data: { user }, error } = await supabase.auth.getUser(token)
  if (error || !user) {
    res.status(401).json({ error: 'Token non valido' })
    return null
  }
  req[verifiedUser] = user
  return user
}

// ── GET /health ───────────────────────────────────────────────────

module.exports = verificaUtente
