require('./server/instrument')

const express = require('express')
const cors = require('cors')
const Sentry = require('@sentry/node')
require('./server/config')
const { isLocalTestEnvironment } = require('./server/utils/localTestSafety')
const { createCorsOptions } = require('./server/corsPolicy')

const chatRoutes = require('./server/routes/chat')
const pdfRoutes = require('./server/routes/pdf')
const clientiRoutes = require('./server/routes/clienti')
const profiloRoutes = require('./server/routes/profilo')
const varieRoutes = require('./server/routes/varie')
const analyticsRoutes = require('./server/routes/analytics')
const accountRoutes = require('./server/routes/account')
const firmaRoutes = require('./server/routes/firma')
const stripeConnectRoutes = require('./server/routes/stripeConnect')
const cronRoutes = require('./server/routes/cron')

const app = express()
app.set('trust proxy', 1)
app.use(cors(createCorsOptions(isLocalTestEnvironment)))
app.use(stripeConnectRoutes.webhookRouter)
app.use(['/api/chat', '/api/converti-recap'], express.json({ limit: '384kb' }))
app.use('/api/elabora-servizi', express.json({ limit: '9mb' }))
app.use('/api/trascrivi', express.json({ limit: '12mb' }))
if (isLocalTestEnvironment() && process.env.PC_ENABLE_LOCAL_SAAS === 'true' &&
    process.env.PC_ENABLE_BILLING_TEST_WEBHOOK === 'true') {
  const { createBillingTestWebhook } = require('./server/utils/stripeBillingTest')
  const { supabase } = require('./server/config')
  app.post('/api/saas/billing/stripe/webhook', express.raw({ type: 'application/json' }),
    createBillingTestWebhook(process.env, async (event) => {
      const { data, error } = await supabase.rpc('saas_store_stripe_test_event', {
        p_id: event.id, p_type: event.type, p_created: event.created,
      })
      if (error) throw error
      return data
    }))
}
const production = process.env.PC_ENVIRONMENT === 'production'
const testBillingRequested = production && (
  process.env.PC_ENABLE_PRODUCTION_BILLING_TEST === 'true' || process.env.PC_ENABLE_BILLING_TEST_WORKER === 'true'
)
let productionTestConfig = null
if (testBillingRequested) {
  if (process.env.PC_ENABLE_PRODUCTION_STRIPE_BILLING === 'true') {
    throw new Error('Stripe Billing Test and Live flags cannot be enabled together')
  }
  const { readBillingTestConfig } = require('./server/utils/stripeBillingTest')
  productionTestConfig = readBillingTestConfig(process.env, { allowProduction: true })
  const { supabase } = require('./server/config')
  const { createBillingTestWebhook } = require('./server/utils/stripeBillingTest')
  app.post('/api/saas/billing/stripe/test-webhook', express.raw({ type: 'application/json' }),
    createBillingTestWebhook(process.env, async (event, payloadSha256) => {
      const { data, error } = await supabase.rpc('billing_test_store_event', {
        p_id: event.id, p_type: event.type, p_created: event.created, p_payload_sha256: `\\x${payloadSha256.toString('hex')}`,
      })
      if (error) throw error
      return data
    }, { allowProduction: true }))
}
// Production Billing is an explicitly gated, separate path. It stays absent
// unless the production deployment is deliberately configured after migrations,
// legal approval, and Stripe live configuration have been reviewed.
if (process.env.PC_ENVIRONMENT === 'production' && process.env.PC_ENABLE_PRODUCTION_SAAS === 'true' &&
    process.env.PC_ENABLE_PRODUCTION_STRIPE_BILLING === 'true' && process.env.PC_BILLING_PROVIDER === 'stripe-live' &&
    /^sk_live_[A-Za-z0-9]+$/.test(process.env.STRIPE_BILLING_SECRET_KEY || '') &&
    /^whsec_[A-Za-z0-9]+$/.test(process.env.STRIPE_BILLING_WEBHOOK_SECRET || '')) {
  const Stripe = require('stripe')
  const { supabase } = require('./server/config')
  const { createProductionBillingWebhook } = require('./server/utils/stripeBillingProductionWebhook')
  const billingStripe = new Stripe(process.env.STRIPE_BILLING_SECRET_KEY, { timeout: 15000, maxNetworkRetries: 1 })
  app.post('/api/saas/billing/stripe/webhook', express.raw({ type: 'application/json' }),
    createProductionBillingWebhook({ stripe: billingStripe, supabase, webhookSecret: process.env.STRIPE_BILLING_WEBHOOK_SECRET }))
}
let googlePlayBilling = null
if (isLocalTestEnvironment() && process.env.PC_ENABLE_LOCAL_SAAS === 'true' &&
    process.env.PC_ENABLE_GOOGLE_PLAY_BILLING === 'true') {
  const { createGooglePlayBilling } = require('./server/routes/googlePlayBilling')
  googlePlayBilling = createGooglePlayBilling()
  app.post('/api/saas/billing/google/rtdn', express.json({ limit: '256kb' }), googlePlayBilling.rtdnHandler)
}
app.use(express.json({ limit: '50mb' }))

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() })
})

if (isLocalTestEnvironment() && process.env.PC_ENABLE_LOCAL_SAAS === 'true') {
  const { router: saasRoutes, guard } = require('./server/routes/saas')
  app.use(saasRoutes)
  app.use(require('./server/routes/saasGrowth').createSaasGrowthRouter())
  app.use(require('./server/routes/aiUsage').createAiUsageRouter())
  if (googlePlayBilling) app.use(googlePlayBilling.router)
  app.post([
    '/api/genera-pdf', '/api/v2/genera-pdf-file', '/api/preventivi/bozza',
    '/api/salva-preventivo', '/api/crea-cliente-da-chat', '/api/upload-logo',
    '/api/preventivi/:id/invia-firma', '/api/preventivi/:id/revoca-firma',
    '/api/preventivi/:id/firma-manuale', '/api/preventivi/:id/annulla-firma',
  ], guard('write'))
  app.post(['/api/chat', '/api/converti-recap', '/api/trascrivi', '/api/elabora-servizi'], guard('ai'))
}
if (process.env.PC_ENVIRONMENT === 'production' && process.env.PC_ENABLE_PRODUCTION_SAAS === 'true') {
  const { router: saasProductionRoutes, guard } = require('./server/routes/saasProduction').createSaasProductionRouter()
  app.use(saasProductionRoutes)
  app.use(require('./server/routes/saasGrowth').createSaasGrowthRouter())
  app.use(require('./server/routes/aiUsage').createAiUsageRouter())
  app.post([
    '/api/genera-pdf', '/api/v2/genera-pdf-file', '/api/preventivi/bozza',
    '/api/salva-preventivo', '/api/crea-cliente-da-chat', '/api/upload-logo',
    '/api/preventivi/:id/invia-firma', '/api/preventivi/:id/revoca-firma',
    '/api/preventivi/:id/firma-manuale', '/api/preventivi/:id/annulla-firma',
  ], guard('write'))
  app.post(['/api/chat', '/api/converti-recap', '/api/trascrivi', '/api/elabora-servizi'], guard('ai'))
}

app.use(chatRoutes)
app.use(pdfRoutes)
app.use(clientiRoutes)
app.use(profiloRoutes)
app.use(varieRoutes)
app.use(analyticsRoutes)
app.use(accountRoutes)
app.use(firmaRoutes)
app.use(stripeConnectRoutes)
app.use(cronRoutes)

if (process.env.SENTRY_DSN) {
  Sentry.setupExpressErrorHandler(app)
}

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err)
  res.status(500).json({ error: 'Errore interno' })
})

const PORT = process.env.PORT || 3001
const HOST = isLocalTestEnvironment() ? '127.0.0.1' : undefined
const server = app.listen(PORT, HOST, () => {
  console.log(`✅ PreventivoAI backend attivo su porta ${PORT}`)
  if (testBillingRequested && process.env.PC_ENABLE_BILLING_TEST_WORKER === 'true') {
    const Stripe = require('stripe')
    const { supabase } = require('./server/config')
    const { startBillingWorkerLoop } = require('./server/utils/billingWorkerLoop')
    const stripe = new Stripe(productionTestConfig.key, { timeout: 15000, maxNetworkRetries: 1 })
    const provider = {
      retrieveEvent: (id) => stripe.events.retrieve(id),
      retrieveSubscription: (id) => stripe.subscriptions.retrieve(id, { expand: ['items.data.price'] }),
      retrieveInvoice: (id) => stripe.invoices.retrieve(id, { expand: ['lines.data.price'] }),
      retrieveCharge: (id) => stripe.charges.retrieve(id, { expand: ['invoice'] }),
      retrieveDispute: (id) => stripe.disputes.retrieve(id),
    }
    const worker = startBillingWorkerLoop({ supabase, provider, prices: productionTestConfig.prices })
    server.on('close', () => { void worker.stop() })
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => server.close(() => { void worker.stop() }))
    }
  }
})

// v2.1
