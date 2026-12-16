const crypto = require('node:crypto')
const { supabase } = require('../config')

const COSTS_USD_MICROS = Object.freeze({
  'anthropic:claude-sonnet-4-6': { inputPerMillion: 3_000_000, outputPerMillion: 15_000_000 },
  'anthropic:claude-haiku-4-5': { inputPerMillion: 1_000_000, outputPerMillion: 5_000_000 },
  'openai:whisper-1': { audioPerMinute: 6_000 },
  'openai:gpt-transcribe': { audioPerMinute: 4_500 },
})

function estimateTokens(text) {
  return Math.max(0, Math.ceil(Buffer.byteLength(String(text || ''), 'utf8') / 4))
}

function estimateTextCost(provider, model, inputTokens, outputTokens) {
  const rates = COSTS_USD_MICROS[`${provider}:${model}`]
  if (!rates) throw new Error('AI model cost is not configured')
  return Math.ceil(((inputTokens * (rates.inputPerMillion || 0)) + (outputTokens * (rates.outputPerMillion || 0))) / 1_000_000)
}

function estimateAudioCost(provider, model, seconds) {
  const rates = COSTS_USD_MICROS[`${provider}:${model}`]
  if (!rates) throw new Error('AI model cost is not configured')
  return Math.ceil(((seconds || 0) * (rates.audioPerMinute || 0)) / 60)
}

function makeRequestId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : crypto.randomUUID()
}

function failureResponse(result) {
  const messages = {
    rate_limited: [429, 'AI_RATE_LIMITED', 'Hai inviato troppe richieste. Riprova tra qualche minuto.'],
    plan_limit_reached: [429, 'AI_MONTHLY_LIMIT_REACHED', 'Hai raggiunto il limite AI del tuo piano per questo mese.'],
    plan_cost_limit_reached: [429, 'AI_MONTHLY_LIMIT_REACHED', 'Hai raggiunto il limite AI del tuo piano per questo mese.'],
    global_cost_limit_reached: [503, 'AI_TEMPORARILY_LIMITED', 'Il servizio AI è temporaneamente sospeso. Riprova più tardi.'],
    account_suspended: [403, 'AI_ACCESS_SUSPENDED', 'L’accesso alle funzioni AI è temporaneamente sospeso per questo account.'],
    plan_not_included: [403, 'AI_NOT_INCLUDED', 'Le funzioni AI non sono incluse nel piano attuale.'],
    entitlement_required: [403, 'AI_SUBSCRIPTION_REQUIRED', 'Per usare questa funzione è necessario un piano con AI attiva.'],
    temporarily_disabled: [503, 'AI_TEMPORARILY_DISABLED', 'Il servizio AI è temporaneamente non disponibile.'],
    duplicate_completed: [409, 'AI_REQUEST_ALREADY_PROCESSED', 'Questa richiesta è già stata elaborata.'],
    duplicate_in_progress: [409, 'AI_REQUEST_IN_PROGRESS', 'Questa richiesta è già in elaborazione.'],
    model_unconfigured: [503, 'AI_MODEL_NOT_CONFIGURED', 'Il servizio AI è temporaneamente non disponibile.'],
    account_unavailable: [503, 'AI_USAGE_UNAVAILABLE', 'Non è stato possibile verificare l’accesso AI. Riprova.'],
    invalid: [400, 'AI_REQUEST_INVALID', 'La richiesta AI non è valida.'],
  }
  const [status, code, message] = messages[result] || [503, 'AI_USAGE_UNAVAILABLE', 'Non è stato possibile verificare l’accesso AI. Riprova.']
  return { status, body: { code, error: message } }
}

async function beginAiRequest({ accountId, requestId, feature, provider, model, inputTokens = 0, outputTokens = 0, audioSeconds = 0,
  db = supabase, env = process.env }) {
  if (env.PC_AI_METERING_ENABLED !== 'true') return { enabled: false, allowed: true, requestId: makeRequestId(requestId) }
  const id = makeRequestId(requestId)
  const estimate = provider === 'openai'
    ? estimateAudioCost(provider, model, audioSeconds)
    : estimateTextCost(provider, model, inputTokens, outputTokens)
  const { data, error } = await db.rpc('saas_ai_reserve', {
    p_account: accountId, p_request: id, p_feature: feature, p_provider: provider, p_model: model,
    p_estimated_input: inputTokens, p_estimated_output: outputTokens, p_estimated_audio_seconds: audioSeconds,
  })
  if (error) throw new Error('AI usage reservation unavailable')
  const row = Array.isArray(data) ? data[0] : data
  if (!row || row.result !== 'reserved') return { enabled: true, allowed: false, ...failureResponse(row?.result), requestId: id }
  return { enabled: true, allowed: true, requestId: id, estimatedCostUsdMicros: estimate, startedAt: Date.now() }
}

async function finishAiRequest(reservation, { state, inputTokens = 0, outputTokens = 0, audioSeconds = 0, actualCostUsdMicros = 0, errorCode = null,
  db = supabase }) {
  if (!reservation?.enabled || !reservation.requestId) return
  const latency = Math.max(0, Date.now() - reservation.startedAt)
  const { data, error } = await db.rpc('saas_ai_finalize', {
    p_request: reservation.requestId, p_state: state, p_input: inputTokens, p_output: outputTokens,
    p_audio: audioSeconds, p_actual_cost: actualCostUsdMicros, p_latency: latency,
    p_error_code: errorCode && /^[a-z0-9_]{1,48}$/.test(errorCode) ? errorCode : null,
  })
  if (error || data !== true) throw new Error('AI usage finalization unavailable')
}

function requestFailureCode(error) {
  const status = Number(error?.status || error?.statusCode)
  return status === 429 ? 'provider_rate_limited' : status >= 500 ? 'provider_unavailable' : 'provider_request_failed'
}

module.exports = { beginAiRequest, finishAiRequest, estimateTokens, estimateTextCost, estimateAudioCost, makeRequestId, requestFailureCode, failureResponse, COSTS_USD_MICROS }
