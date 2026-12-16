const express = require('express')
const router = express.Router()
const verificaUtente = require('../middleware/auth')
const { applicaLimiteAi } = require('../middleware/aiRateLimit')
const {
  applicaLimiteUploadLogo,
  applicaLimiteRegistraPushToken,
} = require('../middleware/pagamentiUploadRateLimit')
const { asyncRoute, sendError } = require('../utils/http')
const { trackAI, trackEvento } = require('../utils/analytics')
const { salvaLogoProfilo } = require('../utils/logoStorage')
const { creaMessaggioClaude } = require('../utils/aiClient')
const { caricaProfilo } = require('../utils/profiloData')
const { parseJsonArrayFromAI } = require('../utils/parseJsonArray')
const { registraPushTokenPerUtente } = require('../utils/pushNotifications')
const { supabase } = require('../config')
const { blockLocalAiWithoutEntitlement } = require('../utils/localSaasAiGate')
const { beginAiRequest, finishAiRequest, estimateTokens, estimateTextCost, requestFailureCode } = require('../utils/aiUsageMeter')

router.get('/api/profilo', asyncRoute(async (req, res) => {
  const user = await verificaUtente(req, res)
  if (!user) return
  const { data, error } = await caricaProfilo(user.id)
  if (error) return sendError(res, error)
  res.json(data)
}))

// ── POST /api/chat ────────────────────────────────────────────────

router.post('/api/upload-logo', express.json(), async (req, res) => {
  const user = await verificaUtente(req, res)
  if (!user) return
  if (!applicaLimiteUploadLogo(user.id, '/api/upload-logo', res)) return
  try {
    const { logo_base64, mime_type } = req.body
    const { logoUrl, error } = await salvaLogoProfilo({ userId: user.id, logoBase64: logo_base64, mimeType: mime_type })
    if (error) return sendError(res, error)
    res.json({ logo_url: logoUrl })
  } catch (err) {
    sendError(res, err)
  }
})

router.post('/api/registra-push-token', express.json(), async (req, res) => {
  const user = await verificaUtente(req, res)
  if (!user) return
  if (!applicaLimiteRegistraPushToken(user.id, '/api/registra-push-token', res)) return
  try {
    const { token } = req.body || {}
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'Token mancante' })
    }
    await registraPushTokenPerUtente(user.id, token.trim())
    res.json({ ok: true })
  } catch (err) {
    sendError(res, err)
  }
})

// ── POST /api/elabora-servizi ───────────────────────────────────────

router.post('/api/elabora-servizi', express.json(), async (req, res) => {
  const user = await verificaUtente(req, res)
  if (!user) return
  if (await blockLocalAiWithoutEntitlement({ supabase, accountId: user.id, res })) return
  if (!applicaLimiteAi(user.id, '/api/elabora-servizi', res)) return
  let reservation
  try {
    const { testo, immagine_base64, mime_type } = req.body || {}
    if (!testo && !immagine_base64) return res.status(400).json({ error: 'Testo o immagine mancante' })
    if (testo !== undefined && (typeof testo !== 'string' || testo.length > 60000)) return res.status(400).json({ code: 'AI_INPUT_INVALID', error: 'Il listino è troppo lungo.' })
    if (immagine_base64 && (typeof immagine_base64 !== 'string' || immagine_base64.length > 11_200_000 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(immagine_base64) ||
      !['image/jpeg','image/png','image/webp','image/gif'].includes(mime_type))) {
      return res.status(400).json({ code: 'AI_IMAGE_INVALID', error: 'Formato immagine non valido o file troppo grande.' })
    }

    const prompt = `Analizza questo listino prezzi e restituisci un array JSON di servizi strutturati.

Il listino può essere tabella (colonne separate da tab), elenco o testo libero.
Per fasce di prezzo (es. 60–100 €, 500–1.200 €) usa il valore medio arrotondato come costo numerico.
Mappa le unità così: Orario/ora -> "ora", Progetto -> "progetto", Giorno/giornata -> "giorno", altrimenti "cad".
Includi TUTTI i servizi presenti nel listino.

Rispondi SOLO con un array JSON valido, niente altro. Formato:
[
  {
    "nome": "Nome servizio",
    "descrizione": "Breve descrizione opzionale",
    "costo": 300,
    "unita": "cad"
  }
]

Per unita usa: cad, ora, giorno, mq, ml, set, progetto
Se il costo non è specificato, metti null.
Se il testo non include una descrizione esplicita per un servizio,
genera tu una breve descrizione plausibile (una frase, max 15 parole)
basata sul nome del servizio e sulla tua conoscenza del settore
(idraulica, elettricista, edilizia, ecc.). Non lasciare mai il campo
descrizione vuoto a meno che il nome del servizio stesso sia troppo
generico o ambiguo per generarne una sensata.`

    const content = immagine_base64
      ? [
          { type: 'image', source: { type: 'base64', media_type: mime_type || 'image/jpeg', data: immagine_base64 } },
          { type: 'text', text: prompt }
        ]
      : `${prompt}\n\nListino:\n${testo}`

    reservation = await beginAiRequest({ accountId: user.id, requestId: req.get('Idempotency-Key'), feature: 'service_import',
      provider: 'anthropic', model: 'claude-sonnet-4-6', inputTokens: immagine_base64 ? 20000 : estimateTokens(content), outputTokens: 4096 })
    if (!reservation.allowed) return res.status(reservation.status).json(reservation.body)

    const { response, latenzaMs } = await creaMessaggioClaude({
      max_tokens: 4096,
      messages: [{ role: 'user', content }]
    })

    if (reservation.enabled) await finishAiRequest(reservation, { state: 'succeeded', inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens, actualCostUsdMicros: estimateTextCost('anthropic', 'claude-sonnet-4-6', response.usage.input_tokens, response.usage.output_tokens) })
    
    trackAI({
      userId: user.id,
      endpoint: '/api/elabora-servizi',
      tokenInput: response.usage.input_tokens,
      tokenOutput: response.usage.output_tokens,
      latenzaMs
    })
    trackEvento({ userId: user.id, evento: 'listino_smart', schermata: 'settings', dati: { tipo: immagine_base64 ? 'foto' : 'testo' } })
    const servizi = parseJsonArrayFromAI(response.content[0].text)
    res.json({ servizi })
  } catch (err) {
    if (reservation?.enabled && reservation.allowed) {
      try { await finishAiRequest(reservation, { state: 'failed', errorCode: requestFailureCode(err) }) } catch { /* leave reservation for accounting */ }
    }
    sendError(res, err)
  }
})

// ── Parser testo preventivo ────────────────────────────────────────

module.exports = router
