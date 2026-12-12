const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const express = require('express')
const Stripe = require('stripe')
const { createClient } = require('@supabase/supabase-js')
const { createBillingTestWebhook } = require('../server/utils/stripeBillingTest')

const PROJECT = 'previcloud-fase-013r-isolated'
const API = 'http://127.0.0.1:56321'
const CONTAINER = 'supabase_db_previcloud-fase-013r-isolated'
const repoRoot = path.resolve(__dirname, '..')
const worker = path.join(repoRoot, 'tools', 'stripe-billing-worker.js')

function localEnvReady() {
  return process.env.PC_ENVIRONMENT === 'local-test' &&
    process.env.PC_SUPABASE_PROJECT_ID === PROJECT && process.env.SUPABASE_URL === API &&
    Boolean(process.env.SUPABASE_SERVICE_KEY)
}

function psql(sql) {
  const result = spawnSync('docker', ['exec', CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error('Local fixture SQL failed')
  return result.stdout.trim()
}

function startWorker(args, overrides = {}, withIpc = false) {
  return spawn(process.execPath, [worker, ...args], {
    cwd: repoRoot,
    env: { ...process.env, PC_BILLING_PROVIDER: 'mock', ...overrides },
    stdio: withIpc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
  })
}

function waitForLine(child, testLine, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => reject(new Error('Timed out waiting for worker checkpoint')), timeoutMs)
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString()
      if (buffer.includes(testLine)) { clearTimeout(timer); resolve(buffer) }
    })
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('close', (code) => {
      if (!buffer.includes(testLine)) { clearTimeout(timer); reject(new Error(`Worker exited before checkpoint (${code})`)) }
    })
  })
}

function finished(child) {
  return new Promise((resolve, reject) => {
    let stdout = ''; let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    child.once('error', reject)
    child.once('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(`Worker exit ${code}: ${stderr}`)))
  })
}

function forceKill(child) {
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/F', '/PID', String(child.pid)], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error('Unable to force-stop crash-test worker process')
    return
  }
  child.kill('SIGKILL')
}

function createEvent(id, type, object, created = Math.floor(Date.now() / 1000)) {
  return { id, type, created, livemode: false, data: { object } }
}

async function postWebhook(port, payload, signature) {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port, path: '/webhook', method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': signature } }, (response) => {
      let body = ''; response.setEncoding('utf8'); response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body: body ? JSON.parse(body) : null }))
    })
    request.on('error', reject); request.end(payload)
  })
}

test('autonomous worker survives a real process crash, recovers the lease, and deduplicates concurrently', { timeout: 180000 }, async (t) => {
  if (!localEnvReady()) return t.skip('requires isolated local Supabase environment from run-stripe-billing-worker-local.ps1')
  assert.equal(process.env.PC_ENABLE_LOCAL_SAAS, 'true')
  assert.equal(process.env.PC_BILLING_PROVIDER, 'mock')
  assert.equal(process.env.SUPABASE_URL, API)
  assert.equal(psql('SELECT current_database()'), 'postgres')
  assert.match(psql(`SELECT current_setting('port')`), /^5432$/)
  assert.match(psql(`SELECT to_regprocedure('public.saas_billing_mark_event_permanent(text,uuid,text)') IS NOT NULL`), /^t$/)

  const mappings = psql("SELECT m.customer_id || '|' || m.account_id::text FROM previcloud_saas.stripe_test_customers m WHERE NOT EXISTS (SELECT 1 FROM previcloud_saas.contracts c WHERE c.account_id=m.account_id) ORDER BY m.created_at DESC LIMIT 1").split('|')
  assert.equal(mappings.length, 2, 'requires a pre-existing synthetic Billing customer mapping')
  const [customerId, accountId] = mappings
  assert.match(customerId, /^cus_[A-Za-z0-9]+$/)
  assert.match(accountId, /^[0-9a-f-]{36}$/i)

  const suffix = `wkr${Date.now()}${Math.random().toString(36).slice(2, 7)}`
  const eventId = `evt_${suffix}`
  const subscriptionId = `sub_${suffix}`
  const invoiceId = `in_${suffix}`
  const created = Math.floor(Date.now() / 1000)
  const periodStart = created - 60
  const periodEnd = created + 30 * 86400
  const invoice = { id: invoiceId, livemode: false, customer: customerId, status: 'paid', paid: true, paid_out_of_band: false,
    parent: { subscription_details: { subscription: subscriptionId } } }
  const subscription = { id: subscriptionId, customer: customerId, livemode: false, status: 'active',
    cancel_at_period_end: false, latest_invoice: invoiceId, items: { data: [{ quantity: 1,
      current_period_start: periodStart, current_period_end: periodEnd,
      price: { id: 'price_mockbase', livemode: false, currency: 'eur', unit_amount: 399,
        recurring: { interval: 'month', interval_count: 1 } } }] } }
  const event = createEvent(eventId, 'customer.subscription.updated', subscription, created)
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'previcloud-billing-worker-'))
  const fixturePath = path.join(tempDir, 'provider-fixtures.json')
  let fixtures
  fs.writeFileSync(fixturePath, JSON.stringify({ events: { [eventId]: event }, subscriptions: { [subscriptionId]: subscription }, invoices: { [invoiceId]: invoice } }), { mode: 0o600 })
  t.after(() => { try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch {} })
  process.env.PC_BILLING_MOCK_FIXTURE_PATH = fixturePath

  const supabase = createClient(API, process.env.SUPABASE_SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } })
  const store = async (incoming) => {
    const { data, error } = await supabase.rpc('saas_store_stripe_test_event', {
      p_id: incoming.id, p_type: incoming.type, p_created: incoming.created,
    })
    if (error) throw new Error('Local inbox write failed')
    return data
  }
  const app = express()
  app.post('/webhook', express.raw({ type: 'application/json' }), createBillingTestWebhook({
    PC_ENVIRONMENT: 'local-test', PC_ENABLE_LOCAL_SAAS: 'true',
    STRIPE_BILLING_TEST_SECRET_KEY: 'sk_test_localBillingWorker',
    STRIPE_BILLING_TEST_WEBHOOK_SECRET: 'whsec_localBillingWorker',
    STRIPE_BILLING_BASE_PRICE_ID: 'price_mockbase', STRIPE_BILLING_AI_PRICE_ID: 'price_mockai',
  }, store))
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => server.close())
  const port = server.address().port
  const stripe = new Stripe('sk_test_localBillingWorker')
  const payload = JSON.stringify(event)
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_localBillingWorker' })
  const firstAck = await postWebhook(port, payload, signature)
  assert.equal(firstAck.status, 202)
  assert.deepEqual(firstAck.body, { received: true, duplicate: false })
  const duplicateAck = await postWebhook(port, payload, signature)
  assert.equal(duplicateAck.status, 202)
  assert.deepEqual(duplicateAck.body, { received: true, duplicate: true })
  assert.equal((await postWebhook(port, payload, 't=1,v1=invalid')).status, 400)

  const crashWorker = startWorker(['--event', eventId, '--once'], { PC_BILLING_WORKER_TEST_PAUSE_AFTER_CLAIM_MS: '120000' })
  await waitForLine(crashWorker, 'lease_acquired')
  forceKill(crashWorker)
  const crashStatus = await supabase.rpc('saas_billing_event_status', { p_id: eventId })
  assert.ifError(crashStatus.error)
  assert.equal(crashStatus.data?.[0]?.state, 'processing', 'event remains durable after worker termination')

  // Wait for the database's real two-minute lease to expire naturally.
  const expiryDeadline = Date.now() + 135000
  let expired = false
  while (Date.now() < expiryDeadline) {
    expired = psql(`SELECT (lease_until<=clock_timestamp())::text FROM previcloud_saas.stripe_test_inbox WHERE event_id='${eventId}'`) === 'true'
    if (expired) break
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  assert.equal(expired, true, 'lease expires according to PostgreSQL time without editing its timestamp')
  const recoveredWorkers = [startWorker(['--event', eventId, '--once']), startWorker(['--event', eventId, '--once'])]
  const results = await Promise.all(recoveredWorkers.map(finished))
  assert.equal(results.join('\n').match(/"outcome":"applied"/g)?.length, 1, 'exactly one concurrent process applies the event')
  assert.equal(results.join('\n').match(/"outcome":"idle"/g)?.length, 1, 'competing process observes the fenced claim')

  const finalStatus = await supabase.rpc('saas_billing_event_status', { p_id: eventId })
  assert.ifError(finalStatus.error)
  assert.equal(finalStatus.data?.[0]?.state, 'completed')
  const auditCount = psql(`SELECT count(*) FROM previcloud_saas.stripe_test_reconciliation_audit WHERE event_id='${eventId}'`)
  const contractCount = psql(`SELECT count(*) FROM previcloud_saas.contracts WHERE external_id='${subscriptionId}'`)
  assert.equal(auditCount, '1')
  assert.equal(contractCount, '1')
  const entitlement = await supabase.rpc('saas_effective_access', { p_account: accountId })
  assert.ifError(entitlement.error)
  assert.equal(entitlement.data?.[0]?.plan, 'base')
  assert.equal(entitlement.data?.[0]?.can_write, true)

  // A continuously running, independent worker must poll and process a newly
  // persisted event without Express invoking it directly.
  const autoEventId = `evt_${suffix}auto`
  const autoSubscriptionId = `sub_${suffix}auto`
  const autoInvoiceId = `in_${suffix}auto`
  const autoSubscription = { ...subscription, id: autoSubscriptionId, latest_invoice: autoInvoiceId }
  const autoInvoice = { ...invoice, id: autoInvoiceId,
    parent: { subscription_details: { subscription: autoSubscriptionId } } }
  const autoEvent = createEvent(autoEventId, 'customer.subscription.updated', autoSubscription, created + 1)
  fixtures = JSON.parse(fs.readFileSync(fixturePath, 'utf8'))
  fixtures.events[autoEventId] = autoEvent
  fixtures.subscriptions[autoSubscriptionId] = autoSubscription
  fixtures.invoices[autoInvoiceId] = autoInvoice
  fs.writeFileSync(fixturePath, JSON.stringify(fixtures), { mode: 0o600 })
  const autoPayload = JSON.stringify(autoEvent)
  const autoSignature = stripe.webhooks.generateTestHeaderString({ payload: autoPayload, secret: 'whsec_localBillingWorker' })
  assert.equal((await postWebhook(port, autoPayload, autoSignature)).status, 202)
  const autonomous = startWorker(['--event', autoEventId], {}, true)
  const autoDeadline = Date.now() + 10000
  let autoCompleted = false
  while (Date.now() < autoDeadline) {
    const current = await supabase.rpc('saas_billing_event_status', { p_id: autoEventId })
    assert.ifError(current.error)
    if (current.data?.[0]?.state === 'completed') { autoCompleted = true; break }
    if (autonomous.exitCode != null) throw new Error('Autonomous polling worker exited unexpectedly')
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  assert.equal(autoCompleted, true)
  autonomous.send({ type: 'shutdown' })
  await finished(autonomous)
  assert.equal(psql(`SELECT count(*) FROM previcloud_saas.stripe_test_reconciliation_audit WHERE event_id='${autoEventId}'`), '1')

  const confirmedDuplicate = await postWebhook(port, payload, signature)
  assert.equal(confirmedDuplicate.status, 202)
  assert.deepEqual(confirmedDuplicate.body, { received: true, duplicate: true })
  assert.equal(psql(`SELECT count(*) FROM previcloud_saas.stripe_test_reconciliation_audit WHERE event_id='${eventId}'`), '1')

  // HTTP persistence failures remain retryable; no acknowledgment is sent.
  const failedStorage = express()
  failedStorage.post('/webhook', express.raw({ type: 'application/json' }), createBillingTestWebhook({
    PC_ENVIRONMENT: 'local-test', PC_ENABLE_LOCAL_SAAS: 'true',
    STRIPE_BILLING_TEST_SECRET_KEY: 'sk_test_localBillingWorker',
    STRIPE_BILLING_TEST_WEBHOOK_SECRET: 'whsec_localBillingWorker',
    STRIPE_BILLING_BASE_PRICE_ID: 'price_mockbase', STRIPE_BILLING_AI_PRICE_ID: 'price_mockai',
  }, async () => { throw new Error('synthetic persistence outage') }))
  const failedServer = await new Promise((resolve) => { const s = failedStorage.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => failedServer.close())
  assert.equal((await postWebhook(failedServer.address().port, payload, signature)).status, 503)

  // Provider retrieval failure schedules the existing exponential retry.
  const retryId = `evt_${suffix}retry`
  assert.equal((await supabase.rpc('saas_store_stripe_test_event', { p_id: retryId, p_type: event.type, p_created: created })).data, 'stored')
  const retryRun = await finished(startWorker(['--event', retryId, '--once']))
  assert.match(retryRun, /"outcome":"retry_scheduled"/)
  const retryStatus = await supabase.rpc('saas_billing_event_status', { p_id: retryId })
  assert.equal(retryStatus.data?.[0]?.last_error_code, 'provider_unavailable')
  assert.ok(new Date(retryStatus.data[0].next_attempt_at).getTime() > Date.now())
  assert.equal(psql(`SELECT count(*) FROM previcloud_saas.stripe_test_reconciliation_audit WHERE event_id='${retryId}'`), '0')

  // Permanent provider mismatch is parked until an explicitly confirmed replay.
  const permanentId = `evt_${suffix}perm`
  const permanentSubscriptionId = `sub_${suffix}perm`
  const permanentInvoiceId = `in_${suffix}perm`
  const permanentSubscription = { ...subscription, id: permanentSubscriptionId, latest_invoice: permanentInvoiceId }
  const permanentInvoice = { ...invoice, id: permanentInvoiceId,
    parent: { subscription_details: { subscription: permanentSubscriptionId } } }
  const permanentEvent = createEvent(permanentId, 'customer.subscription.updated', permanentSubscription, created)
  fixtures = JSON.parse(fs.readFileSync(fixturePath, 'utf8'))
  fixtures.events[permanentId] = { ...permanentEvent, livemode: true }
  fixtures.subscriptions[permanentSubscriptionId] = permanentSubscription
  fixtures.invoices[permanentInvoiceId] = permanentInvoice
  fs.writeFileSync(fixturePath, JSON.stringify(fixtures), { mode: 0o600 })
  assert.equal((await supabase.rpc('saas_store_stripe_test_event', { p_id: permanentId, p_type: permanentEvent.type, p_created: created })).data, 'stored')
  const permanentRun = await finished(startWorker(['--event', permanentId, '--once']))
  assert.match(permanentRun, /"outcome":"failed_permanent"/)
  let permanentStatus = await supabase.rpc('saas_billing_event_status', { p_id: permanentId })
  assert.equal(permanentStatus.data?.[0]?.state, 'failed')
  assert.equal(permanentStatus.data?.[0]?.last_error_code, 'unverified')
  assert.equal(permanentStatus.data[0].next_attempt_at, 'infinity')
  assert.equal(psql(`SELECT count(*) FROM previcloud_saas.stripe_test_reconciliation_audit WHERE event_id='${permanentId}'`), '0')
  assert.equal(psql(`SELECT count(*) FROM previcloud_saas.contracts WHERE external_id='${permanentSubscriptionId}'`), '0')
  const requeue = await finished(startWorker(['--requeue', permanentId, 'unverified', 'operator-reviewed']))
  assert.match(requeue, /requeued/)
  permanentStatus = await supabase.rpc('saas_billing_event_status', { p_id: permanentId })
  assert.equal(permanentStatus.data?.[0]?.state, 'pending')
  fixtures.events[permanentId] = permanentEvent
  fs.writeFileSync(fixturePath, JSON.stringify(fixtures), { mode: 0o600 })
  const reviewedReplay = await finished(startWorker(['--event', permanentId, '--once']))
  assert.match(reviewedReplay, /"outcome":"applied"/)
  assert.equal((await supabase.rpc('saas_billing_event_status', { p_id: permanentId })).data?.[0]?.state, 'completed')
})
