const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const Stripe = require('stripe')
const { createClient } = require('@supabase/supabase-js')

const PROJECT = 'previcloud-fase-013r-isolated'
const API = 'http://127.0.0.1:56321'
const CONTAINER = 'supabase_db_previcloud-fase-013r-isolated'
const root = path.resolve(__dirname, '..')

function psql(sql) {
  const result = spawnSync('docker', ['exec', CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error('Local verification query failed')
  return result.stdout.trim()
}

async function post(port, payload, signature) {
  const response = await fetch(`http://127.0.0.1:${port}/api/saas/billing/stripe/webhook`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: payload,
  })
  return { status: response.status, body: await response.json() }
}

function runWorker(eventId) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'tools/stripe-billing-worker.js'), '--event', eventId, '--once'], {
      cwd: root, env: { ...process.env, PC_BILLING_PROVIDER: 'mock' }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''; let err = ''
    child.stdout.on('data', (chunk) => { out += chunk.toString() })
    child.stderr.on('data', (chunk) => { err += chunk.toString() })
    child.once('error', reject)
    child.once('close', (code) => code === 0 ? resolve(out) : reject(new Error(`Worker exit ${code}: ${err}`)))
  })
}

test('registered Billing webhook path persists over HTTP and is consumed by the separate worker', { timeout: 20000 }, async (t) => {
  if (process.env.PC_ENVIRONMENT !== 'local-test' || process.env.PC_SUPABASE_PROJECT_ID !== PROJECT ||
      process.env.SUPABASE_URL !== API || !process.env.SUPABASE_SERVICE_KEY) {
    return t.skip('requires the isolated local Supabase environment')
  }
  assert.equal(psql('SELECT current_database()'), 'postgres')
  const map = psql("SELECT customer_id FROM previcloud_saas.stripe_test_customers m WHERE NOT EXISTS (SELECT 1 FROM previcloud_saas.contracts c WHERE c.account_id=m.account_id) ORDER BY m.created_at DESC LIMIT 1")
  assert.match(map, /^cus_[A-Za-z0-9]+$/)
  const customerId = map
  const suffix = `http${Date.now()}${Math.random().toString(36).slice(2, 7)}`
  const eventId = `evt_${suffix}`; const subscriptionId = `sub_${suffix}`; const invoiceId = `in_${suffix}`
  const now = Math.floor(Date.now() / 1000)
  const invoice = { id: invoiceId, livemode: false, customer: customerId, status: 'paid', paid: true, paid_out_of_band: false,
    parent: { subscription_details: { subscription: subscriptionId } } }
  const subscription = { id: subscriptionId, customer: customerId, livemode: false, status: 'active',
    cancel_at_period_end: false, latest_invoice: invoiceId, items: { data: [{ quantity: 1,
      current_period_start: now - 60, current_period_end: now + 30 * 86400,
      price: { id: 'price_mockbase', livemode: false, currency: 'eur', unit_amount: 399,
        recurring: { interval: 'month', interval_count: 1 } } }] } }
  const event = { id: eventId, type: 'customer.subscription.updated', created: now, livemode: false, data: { object: subscription } }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'previcloud-billing-http-'))
  const fixturePath = path.join(tempDir, 'provider.json')
  fs.writeFileSync(fixturePath, JSON.stringify({ events: { [eventId]: event }, subscriptions: { [subscriptionId]: subscription }, invoices: { [invoiceId]: invoice } }), { mode: 0o600 })
  process.env.PC_BILLING_MOCK_FIXTURE_PATH = fixturePath

  const portServer = net.createServer()
  await new Promise((resolve) => portServer.listen(0, '127.0.0.1', resolve))
  const port = portServer.address().port
  await new Promise((resolve) => portServer.close(resolve))
  const backend = spawn(process.execPath, ['server.js'], { cwd: root, env: {
    ...process.env, PORT: String(port), PC_ENVIRONMENT: 'local-test', PC_ENABLE_LOCAL_SAAS: 'true',
    PC_ENABLE_BILLING_TEST_WEBHOOK: 'true', PC_BILLING_PROVIDER: 'mock',
    PC_BILLING_RETURN_ORIGIN: 'http://127.0.0.1:3000',
    STRIPE_BILLING_TEST_SECRET_KEY: 'sk_test_localBillingWorker',
    STRIPE_BILLING_TEST_WEBHOOK_SECRET: 'whsec_localBillingWorker',
    STRIPE_BILLING_BASE_PRICE_ID: 'price_mockbase', STRIPE_BILLING_AI_PRICE_ID: 'price_mockai',
    STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '', STRIPE_WEBHOOK_SECRET_CONNECT: '',
    RESEND_API_KEY: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', SENTRY_DSN: '',
  }, stdio: 'ignore' })
  t.after(() => {
    try { if (backend.exitCode == null) backend.kill() } catch {}
    try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch {}
  })
  let healthy = false
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) { healthy = true; break } } catch {}
    if (backend.exitCode != null) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.equal(healthy, true, 'actual local server starts on its loopback listener')

  const stripe = new Stripe('sk_test_localBillingWorker')
  const payload = JSON.stringify(event)
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_localBillingWorker' })
  assert.deepEqual(await post(port, payload, signature), { status: 202, body: { received: true, duplicate: false } })
  assert.deepEqual(await post(port, payload, signature), { status: 202, body: { received: true, duplicate: true } })
  assert.equal((await post(port, payload, 't=1,v1=invalid')).status, 400)
  const livePayload = JSON.stringify({ ...event, id: `evt_${suffix}live`, livemode: true })
  const liveSignature = stripe.webhooks.generateTestHeaderString({ payload: livePayload, secret: 'whsec_localBillingWorker' })
  assert.equal((await post(port, livePayload, liveSignature)).status, 400)

  const output = await runWorker(eventId)
  assert.match(output, /"outcome":"applied"/)
  const supabase = createClient(API, process.env.SUPABASE_SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } })
  const status = await supabase.rpc('saas_billing_event_status', { p_id: eventId })
  assert.ifError(status.error)
  assert.equal(status.data?.[0]?.state, 'completed')
  assert.equal(psql(`SELECT count(*) FROM previcloud_saas.stripe_test_reconciliation_audit WHERE event_id='${eventId}'`), '1')
})
