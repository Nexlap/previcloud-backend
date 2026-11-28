require('./server/instrument')

const express = require('express')
const cors = require('cors')
const Sentry = require('@sentry/node')
require('./server/config')
const { isLocalTestEnvironment } = require('./server/utils/localTestSafety')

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
const ALLOWED_ORIGINS = [
  'https://previcloud.it',
  'https://www.previcloud.it',
  'https://previcloud-web.vercel.app',
  'http://localhost:1420',      // Tauri dev
  'http://localhost:3000',      // Next.js dev
  'tauri://localhost',          // Tauri produzione
  'https://tauri.localhost',    // Tauri produzione alternativo
  'http://tauri.localhost',     // Tauri produzione Windows
]

app.use(cors({
  origin: (origin, callback) => {
    // Permetti richieste senza origin (mobile nativo, curl, Railway health check)
    if (!origin) return callback(null, true)
    if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true)
    // Il frontend locale può usare l'host loopback numerico; non abilitarlo nelle build normali.
    if (isLocalTestEnvironment() && ['http://127.0.0.1:3000'].includes(origin)) {
      return callback(null, true)
    }
    callback(new Error(`CORS bloccato: origine non permessa — ${origin}`))
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
}))
app.use(stripeConnectRoutes.webhookRouter)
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
app.use(express.json({ limit: '50mb' }))

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() })
})

if (isLocalTestEnvironment() && process.env.PC_ENABLE_LOCAL_SAAS === 'true') {
  const { router: saasRoutes, guard } = require('./server/routes/saas')
  app.use(saasRoutes)
  app.post([
    '/api/genera-pdf', '/api/v2/genera-pdf-file', '/api/preventivi/bozza',
    '/api/salva-preventivo', '/api/crea-cliente-da-chat', '/api/upload-logo',
    '/api/crea-link-pagamento', '/api/crea-link-pagamento-rata',
    '/api/stripe/connetti-account', '/api/stripe/onboarding-link',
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
app.listen(PORT, HOST, () => {
  console.log(`✅ PreventivoAI backend attivo su porta ${PORT}`)
})

// v2.1
