const crypto = require('node:crypto')
const { supabase } = require('../config')
const { generaHtmlPreventivo } = require('./preventivoHtml')
const { generaPdfBufferDaHtml } = require('./pdfRenderer')
const {
  BUCKET_PREVENTIVI_PDF,
  SIGNED_URL_EXPIRY_ARTIGIANO_SEC,
  createSignedPreventiviPdfUrl,
} = require('./pdfSignedUrls')

function hashRichiesta(body, preventivoId) {
  const canonical = JSON.stringify({
    preventivo_id: preventivoId,
    testo: body.testo,
    template: body.template || null,
    versione_padre_id: body.versione_padre_id || null,
    cliente_id: body.cliente_id || null,
    nascondi_prezzi: !!body.nascondi_prezzi,
    titolo: body.titolo || null,
  })
  return crypto.createHash('sha256').update(canonical).digest('hex')
}

function erroreHttp(message, status, code) {
  const error = new Error(message)
  error.status = status
  error.code = code
  return error
}

function bufferDaDownload(data) {
  if (!data) return null
  return Buffer.from(data)
}

async function scaricaEmissioneCompletata(emissione) {
  const { data, error } = await supabase.storage
    .from(BUCKET_PREVENTIVI_PDF)
    .download(emissione.storage_path)
  if (error || !data) {
    throw erroreHttp('PDF emesso ma non recuperabile dallo Storage; contattare il supporto.', 503, 'EMISSION_STORAGE_MISSING')
  }
  const pdfBuffer = bufferDaDownload(await data.arrayBuffer())
  const checksum = crypto.createHash('sha256').update(pdfBuffer).digest('hex')
  if (checksum !== emissione.pdf_sha256) {
    throw erroreHttp('Verifica integrità PDF non riuscita; contattare il supporto.', 503, 'EMISSION_CHECKSUM_MISMATCH')
  }
  const pdfUrl = await createSignedPreventiviPdfUrl(emissione.storage_path, SIGNED_URL_EXPIRY_ARTIGIANO_SEC)
  return {
    pdf_base64: pdfBuffer.toString('base64'),
    versione: emissione.versione,
    numeroPreventivo: emissione.numero_preventivo,
    numeroProvvisorio: false,
    preventivo_id: emissione.preventivo_id,
    storage_path: emissione.storage_path,
    pdf_url: pdfUrl || undefined,
    expires_in: pdfUrl ? SIGNED_URL_EXPIRY_ARTIGIANO_SEC : undefined,
    replay: true,
  }
}

async function scaricaDraft(userId, preventivoId) {
  const { data, error } = await supabase.from('preventivi')
    .select('id, user_id, stato, numero_preventivo, testo_preventivo, importo_totale, cliente_id, nome_cliente, titolo, template, versione, preventivo_padre_id, deleted_at')
    .eq('id', preventivoId)
    .eq('user_id', userId)
    .is('deleted_at', null)
    .maybeSingle()
  if (error) throw error
  if (!data) throw erroreHttp('Bozza non trovata', 404, 'DRAFT_NOT_FOUND')
  return data
}

async function completaEmissionePdf(user, body, dependencies = {}) {
  const renderPdf = dependencies.renderPdf || generaPdfBufferDaHtml
  const uploadPdf = dependencies.uploadPdf || uploadPdfDeterministico
  const waitAfterRender = dependencies.waitAfterRender
  const preventivoId = body.preventivo_id
  if (!preventivoId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(preventivoId)) {
    throw erroreHttp('Salvare la bozza prima di emettere il PDF.', 428, 'PREVENTIVO_DRAFT_REQUIRED')
  }
  if (typeof body.testo !== 'string' || !body.testo.trim()) {
    throw erroreHttp('Testo preventivo mancante.', 400, 'PDF_TEXT_REQUIRED')
  }

  const draft = await scaricaDraft(user.id, preventivoId)
  if (body.cliente_id && body.cliente_id !== draft.cliente_id) {
    throw erroreHttp('Il cliente non corrisponde alla bozza salvata.', 409, 'DRAFT_CLIENT_MISMATCH')
  }

  const requestPayload = {
    preventivo_id: preventivoId,
    testo: body.testo,
    template: body.template || draft.template || null,
    versione_padre_id: draft.preventivo_padre_id || null,
    cliente_id: draft.cliente_id || null,
    nascondi_prezzi: !!body.nascondi_prezzi,
    titolo: body.titolo || draft.titolo || null,
  }
  const requestHash = hashRichiesta(requestPayload, preventivoId)
  const leaseToken = crypto.randomUUID()
  const { data: reserved, error: reserveError } = await supabase.rpc('riserva_emissione_preventivo', {
    p_user_id: user.id,
    p_preventivo_id: preventivoId,
    p_idempotency_key: preventivoId,
    p_request_hash: requestHash,
    p_request_payload: requestPayload,
    p_lease_token: leaseToken,
    p_anno: new Date().getFullYear(),
  })
  if (reserveError) {
    if (reserveError.code === '23505') throw erroreHttp('Questa bozza è già associata a un’altra richiesta di emissione.', 409, 'EMISSION_REQUEST_CONFLICT')
    if (reserveError.code === 'P0002') throw erroreHttp('Bozza o profilo non trovato.', 404, 'DRAFT_NOT_FOUND')
    if (reserveError.code === '55000') throw erroreHttp('Questa bozza è già stata emessa o non è più modificabile.', 409, 'DRAFT_ALREADY_FINALIZED')
    throw reserveError
  }
  const emissione = Array.isArray(reserved) ? reserved[0] : reserved
  if (!emissione) throw erroreHttp('Prenotazione numerazione non disponibile.', 503, 'EMISSION_RESERVATION_FAILED')
  if (!emissione.acquisita) {
    if (emissione.stato === 'completed') return scaricaEmissioneCompletata({ ...emissione, preventivo_id: preventivoId, versione: draft.versione })
    throw erroreHttp('Emissione già in corso. Riprova tra qualche secondo.', 409, 'EMISSION_IN_PROGRESS')
  }

  let heartbeatBusy = false
  const heartbeat = setInterval(async () => {
    if (heartbeatBusy) return
    heartbeatBusy = true
    try {
      await supabase.rpc('rinnova_lease_emissione_preventivo', {
        p_user_id: user.id,
        p_emissione_id: emissione.emissione_id,
        p_lease_token: leaseToken,
      })
    } catch {
      // L'operazione principale convalida nuovamente la lease prima di completare.
    } finally {
      heartbeatBusy = false
    }
  }, 30_000)
  heartbeat.unref?.()

  try {
    let html = emissione.html_snapshot
    const { data: snapshot, error: snapshotError } = await supabase.rpc('carica_snapshot_emissione_preventivo', {
      p_user_id: user.id,
      p_emissione_id: emissione.emissione_id,
    })
    if (snapshotError) throw snapshotError
    const saved = Array.isArray(snapshot) ? snapshot[0] : snapshot
    const savedRequest = saved?.request_payload
    if (!savedRequest?.testo || savedRequest.preventivo_id !== preventivoId) {
      throw erroreHttp('Dati emissione incompleti; contattare il supporto.', 503, 'EMISSION_SNAPSHOT_MISSING')
    }
    html = saved.html_snapshot || html
    const testoEmissione = saved.testo_snapshot || savedRequest.testo
    const titoloEmissione = saved.titolo_snapshot || savedRequest.titolo || ''
    if (!html) {
      const result = await generaHtmlPreventivo({
        body: {
          testo: testoEmissione,
          template: savedRequest.template || draft.template,
          versione_padre_id: draft.preventivo_padre_id || null,
          cliente_id: draft.cliente_id || '',
          nascondi_prezzi: !!savedRequest.nascondi_prezzi,
        },
      }, user, { assegnaNumero: false, numeroPreventivoOverride: emissione.numero_preventivo })
      html = result.html
      const { data: snapshot, error: snapshotError } = await supabase.rpc('salva_snapshot_emissione_preventivo', {
        p_user_id: user.id,
        p_emissione_id: emissione.emissione_id,
        p_lease_token: leaseToken,
        p_html: html,
        p_testo: testoEmissione,
        p_titolo: titoloEmissione,
      })
      if (snapshotError) throw snapshotError
      html = snapshot
    }

    const pdfBuffer = Buffer.from(await renderPdf(html))
    if (waitAfterRender) await waitAfterRender()
    const storagePath = `${user.id}/emissioni/${emissione.emissione_id}.pdf`
    const storedBuffer = await uploadPdf(user.id, emissione.emissione_id, storagePath, pdfBuffer)
    const pdfSha256 = crypto.createHash('sha256').update(storedBuffer).digest('hex')

    const { error: completeError } = await supabase.rpc('completa_emissione_preventivo', {
      p_user_id: user.id,
      p_emissione_id: emissione.emissione_id,
      p_lease_token: leaseToken,
      p_testo: testoEmissione,
      p_titolo: titoloEmissione,
      p_storage_path: storagePath,
      p_pdf_sha256: pdfSha256,
    })
    if (completeError) throw completeError

    const pdfUrl = await createSignedPreventiviPdfUrl(storagePath, SIGNED_URL_EXPIRY_ARTIGIANO_SEC)
    return {
      pdf_base64: storedBuffer.toString('base64'),
      versione: draft.versione,
      numeroPreventivo: emissione.numero_preventivo,
      numeroProvvisorio: false,
      preventivo_id: preventivoId,
      storage_path: storagePath,
      pdf_url: pdfUrl || undefined,
      expires_in: pdfUrl ? SIGNED_URL_EXPIRY_ARTIGIANO_SEC : undefined,
      replay: false,
    }
  } catch (error) {
    const code = error?.code === 'PDF_RENDER_FAILED'
      ? 'RENDER_FAILED'
      : error?.code === 'PDF_STORAGE_FAILED'
        ? 'STORAGE_FAILED'
        : 'EMISSION_FAILED'
    try {
      await supabase.rpc('fallisce_emissione_preventivo', {
        p_user_id: user.id,
        p_emissione_id: emissione.emissione_id,
        p_lease_token: leaseToken,
        p_errore_codice: code,
      })
    } catch {
      // Il ledger resta comunque recuperabile alla scadenza della lease.
    }
    if (error?.status) throw error
    console.error('[preventivoEmissione] emission failed:', code)
    throw erroreHttp('Impossibile completare il PDF. Riprova: il numero prenotato verrà conservato.', 502, code)
  } finally {
    clearInterval(heartbeat)
  }
}

async function uploadPdfDeterministico(userId, emissioneId, storagePath, pdfBuffer) {
  const expectedPath = `${userId}/emissioni/${emissioneId}.pdf`
  if (storagePath !== expectedPath) {
    const error = new Error('Unexpected emission storage path')
    error.code = 'PDF_STORAGE_FAILED'
    throw error
  }
  const bucket = supabase.storage.from(BUCKET_PREVENTIVI_PDF)
  const { error: uploadError } = await bucket.upload(storagePath, pdfBuffer, {
    contentType: 'application/pdf',
    upsert: false,
  })
  if (!uploadError) return pdfBuffer

  // Un retry può trovare l'oggetto già caricato prima di un crash/timeout DB.
  const { data, error: downloadError } = await bucket.download(storagePath)
  if (downloadError || !data) {
    const error = new Error('PDF Storage upload failed')
    error.code = 'PDF_STORAGE_FAILED'
    throw error
  }
  const existing = Buffer.from(await data.arrayBuffer())
  if (!existing.length) {
    const error = new Error('PDF Storage object is empty')
    error.code = 'PDF_STORAGE_FAILED'
    throw error
  }
  return existing
}

module.exports = { completaEmissionePdf, hashRichiesta }
