const express = require('express')
const router = express.Router()
const verificaUtente = require('../middleware/auth')
const { sendError } = require('../utils/http')
const { supabase } = require('../config')
const { generaHtmlPreventivo } = require('../utils/preventivoHtml')
const { completaEmissionePdf } = require('../utils/preventivoEmissione')
const { caricaRataAbbonamento, caricaStripeProfiloArtigiano, creaSessionePagamento, getStripeClient, scadiSessionePagamento } = require('../utils/stripePayments')
const { trackEvento } = require('../utils/analytics')
const {
  SIGNED_URL_EXPIRY_ARTIGIANO_SEC,
  signedUrlArtigianoPdfReference,
} = require('../utils/pdfSignedUrls')
const {
  creaPreventivoBozza,
} = require('../utils/preventivoBozza')
const { generaPdfFileRateLimit, generaPdfRateLimit } = require('../middleware/pdfRateLimit')
const {
  applicaLimiteLinkPagamento,
  applicaLimiteLinkPagamentoRata,
} = require('../middleware/pagamentiUploadRateLimit')

const stripe = getStripeClient()

async function authForGeneraPdfFile(req, res, next) {
  const user = await verificaUtente(req, res)
  if (!user) return
  req.pdfUser = user
  next()
}

function sendRouteError(res, err) {
  if (err?.status && err.status >= 400 && err.status < 600) {
    const message = err.status >= 500
      ? 'Impossibile completare l’operazione. Riprova mantenendo la stessa bozza.'
      : err.message
    return res.status(err.status).json({ error: message, ...(err.code ? { code: err.code } : {}) })
  }
  return sendError(res, err)
}

function dataScadenzaRata(anno, mese, giornoScadenza) {
  const ultimoGiorno = new Date(anno, mese, 0).getDate()
  const giorno = Math.min(Math.max(1, giornoScadenza || 1), ultimoGiorno)
  return new Date(anno, mese - 1, giorno)
}

function formatDataIt(date) {
  return date.toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' })
}

router.post('/api/genera-pdf', express.json(), authForGeneraPdfFile, generaPdfRateLimit, async (req, res) => {
  const user = req.pdfUser
  try {
    const { html, versione, numeroPreventivo, numeroProvvisorio } = await generaHtmlPreventivo(req, user, { assegnaNumero: false })
    res.json({ html, versione, numeroPreventivo, numeroProvvisorio })
  } catch (err) {
    sendError(res, err)
  }
})

router.post('/api/v2/genera-pdf-file', express.json(), authForGeneraPdfFile, generaPdfFileRateLimit, async (req, res) => {
  const user = req.pdfUser
  try {
    const payload = await completaEmissionePdf(user, req.body)
    trackEvento({ userId: user.id, evento: 'pdf_generato', schermata: 'preventivo-pdf', dati: { versione: payload.versione, replay: payload.replay } })
    return res.json(payload)
  } catch (err) {
    sendRouteError(res, err)
  }
})

router.post('/api/preventivi/bozza', express.json(), async (req, res) => {
  const user = await verificaUtente(req, res)
  if (!user) return
  try {
    const data = await creaPreventivoBozza(user.id, req.body)
    res.json(data)
  } catch (err) {
    sendRouteError(res, err)
  }
})

router.get('/api/preventivi/:id/pdf-url', async (req, res) => {
  const user = await verificaUtente(req, res)
  if (!user) return

  try {
    const { data: preventivo, error } = await supabase
      .from('preventivi')
      .select('pdf_url, user_id')
      .eq('id', req.params.id)
      .single()

    if (error || !preventivo || preventivo.user_id !== user.id) {
      return res.status(404).json({ error: 'Preventivo non trovato' })
    }
    if (!preventivo.pdf_url) {
      return res.status(404).json({ error: 'PDF non disponibile' })
    }

    const pdfUrl = await signedUrlArtigianoPdfReference(preventivo.pdf_url)
    if (!pdfUrl) {
      return res.status(400).json({ error: 'Riferimento PDF non valido' })
    }

    res.json({
      pdf_url: pdfUrl,
      expires_in: SIGNED_URL_EXPIRY_ARTIGIANO_SEC,
    })
  } catch (err) {
    sendError(res, err)
  }
})

// ── POST /api/crea-link-pagamento ──────────────────────────────────────

router.post('/api/crea-link-pagamento', express.json(), async (req, res) => {
  const user = await verificaUtente(req, res)
  if (!user) return
  if (!applicaLimiteLinkPagamento(user.id, '/api/crea-link-pagamento', res)) return
  if (!stripe) return res.status(500).json({ error: 'Stripe non configurato' })

  try {
    const { preventivo_id, descrizione } = req.body

    if (!preventivo_id) {
      return res.status(400).json({ error: 'preventivo_id obbligatorio' })
    }

    // Carica importo dal DB — non si fida del client
    const { data: preventivo, error: prevErr } = await supabase
      .from('preventivi')
      .select('id, importo_totale, user_id, is_ultimo, stripe_session_id')
      .eq('id', preventivo_id)
      .eq('user_id', user.id)
      .is('deleted_at', null)
      .maybeSingle()

    if (prevErr || !preventivo) {
      return res.status(404).json({ error: 'Preventivo non trovato' })
    }

    if (!preventivo.is_ultimo) {
      return res.status(400).json({
        error: 'Impossibile creare un link di pagamento per una versione non più attuale del preventivo',
      })
    }

    if (!preventivo.importo_totale || preventivo.importo_totale <= 0) {
      return res.status(400).json({ error: 'Importo preventivo non valido' })
    }

    const amount = Math.round(preventivo.importo_totale * 100)
    if (amount < 50) {
      return res.status(400).json({ error: 'Importo troppo basso (minimo €0,50)' })
    }

    if (preventivo.stripe_session_id) {
      const profilo = await caricaStripeProfiloArtigiano(user.id)
      const existingSession = await stripe.checkout.sessions.retrieve(
        preventivo.stripe_session_id,
        profilo?.stripe_account_id ? { stripeAccount: profilo.stripe_account_id } : undefined,
      )
      if (existingSession.status === 'open' && existingSession.url) {
        return res.json({ payment_url: existingSession.url, stripe_session_id: existingSession.id, replay: true })
      }
      return res.status(409).json({
        error: 'Il link di pagamento non è più attivo. Crea una nuova versione del preventivo per generarne uno nuovo.',
        code: 'PAYMENT_SESSION_NOT_REUSABLE',
      })
    }

    const session = await creaSessionePagamento({
      amount,
      descrizione: descrizione || `Preventivo`,
      metadata: {
        user_id: user.id,
        preventivo_id: preventivo.id,
        tipo: 'preventivo',
        importo_atteso: String(amount),
      },
      idempotencyKey: `previcloud-payment-${user.id}-${preventivo.id}`,
    })

    const { error: persistError } = await supabase
      .from('preventivi')
      .update({ stripe_session_id: session.id })
      .eq('id', preventivo.id)
      .eq('user_id', user.id)
    if (persistError) throw persistError

    trackEvento({ userId: user.id, evento: 'stripe_link_creato', schermata: 'preventivo-pdf', dati: { importo: preventivo.importo_totale } })
    res.json({ payment_url: session.url, stripe_session_id: session.id })
  } catch (err) {
    sendError(res, err)
  }
})
// ── POST /api/crea-link-pagamento-rata ────────────────────────────
router.post('/api/crea-link-pagamento-rata', express.json(), async (req, res) => {
  const user = await verificaUtente(req, res)
  if (!user) return
  if (!applicaLimiteLinkPagamentoRata(user.id, '/api/crea-link-pagamento-rata', res)) return
  if (!stripe) return res.status(500).json({ error: 'Stripe non configurato' })

  try {
    const { rata_id, cliente_nome } = req.body
    if (!rata_id) return res.status(400).json({ error: 'rata_id mancante' })

    // Carica rata e abbonamento
    const rata = await caricaRataAbbonamento(rata_id)

    if (!rata) return res.status(404).json({ error: 'Rata non trovata' })
    if (rata.abbonamenti.user_id !== user.id) return res.status(403).json({ error: 'Non autorizzato' })

    const residuo = rata.importo - (rata.acconto || 0)
    if (residuo <= 0) return res.status(400).json({ error: 'Rata già saldata' })

    // Invalida eventuale sessione precedente ancora aperta (anti doppio addebito)
    if (rata.stripe_session_id) {
      await scadiSessionePagamento(rata.stripe_session_id, user.id)
    }

    const MESI = ['Gennaio','Febbraio','Marzo','Aprile','Maggio','Giugno','Luglio','Agosto','Settembre','Ottobre','Novembre','Dicembre']
    const descrizione = rata.abbonamenti?.giorno_scadenza
      ? `Canone — scade il ${formatDataIt(dataScadenzaRata(rata.anno, rata.mese, rata.abbonamenti.giorno_scadenza))}${cliente_nome ? ` — ${cliente_nome}` : ''}`
      : `Canone ${MESI[rata.mese - 1]} ${rata.anno}${cliente_nome ? ` — ${cliente_nome}` : ''}`

    const session = await creaSessionePagamento({
      amount: Math.round(residuo * 100),
      descrizione,
      metadata: { user_id: user.id, rata_id, tipo: 'abbonamento' }
    })

    await supabase
      .from('rate_abbonamento')
      .update({ stripe_session_id: session.id })
      .eq('id', rata_id)

    res.json({ payment_url: session.url, stripe_session_id: session.id })
  } catch (err) {
    sendError(res, err)
  }
})

module.exports = router
