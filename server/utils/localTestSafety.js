const LOCAL_TEST_ENVIRONMENT = 'local-test'
const LOCAL_TEST_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '10.0.2.2', 'host.docker.internal'])

function isLocalTestEnvironment(env = process.env) {
  return env.PC_ENVIRONMENT === LOCAL_TEST_ENVIRONMENT
}

function assertLocalTestSupabaseTarget(urlValue, env = process.env) {
  if (!isLocalTestEnvironment(env)) return
  if (!urlValue) throw new Error('PC_ENVIRONMENT=local-test richiede SUPABASE_URL locale.')

  let url
  try {
    url = new URL(urlValue)
  } catch {
    throw new Error('SUPABASE_URL non è un URL valido per local-test.')
  }

  if (!['http:', 'https:'].includes(url.protocol) || !LOCAL_TEST_HOSTS.has(url.hostname)) {
    throw new Error('local-test rifiuta SUPABASE_URL non locale.')
  }
}

function assertTestStripeKey(key, env = process.env) {
  if (!isLocalTestEnvironment(env) || !key) return
  if (!/^(sk|rk)_test_/.test(key)) {
    throw new Error('local-test rifiuta chiavi Stripe diverse dalla modalità test.')
  }
}

function assertExternalServiceAllowed(service, env = process.env) {
  if (!isLocalTestEnvironment(env)) return
  if (service === 'ai' && env.PC_ALLOW_PAID_AI_TESTS === 'true') return
  throw new Error(`Servizio esterno ${service} disabilitato in local-test.`)
}

function assertLocalTestConfiguration(env = process.env) {
  if (!isLocalTestEnvironment(env)) return
  assertLocalTestSupabaseTarget(env.SUPABASE_URL, env)
  assertTestStripeKey(env.STRIPE_SECRET_KEY, env)
}

module.exports = {
  assertExternalServiceAllowed,
  assertLocalTestConfiguration,
  assertLocalTestSupabaseTarget,
  assertTestStripeKey,
  isLocalTestEnvironment,
}
