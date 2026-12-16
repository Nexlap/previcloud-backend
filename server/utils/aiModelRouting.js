const MODELS = Object.freeze({
  sonnet: 'claude-sonnet-4-6',
  haiku: 'claude-haiku-4-5',
})

function modelForFeature(feature, env = process.env) {
  if (feature === 'quote_recap' && env.PC_AI_ROUTING_SIMPLE_MODEL === 'true') return MODELS.haiku
  return MODELS.sonnet
}

function transcriptionModel(env = process.env) {
  return env.PC_AI_TRANSCRIPTION_MODEL === 'gpt-transcribe' ? 'gpt-transcribe' : 'whisper-1'
}

module.exports = { MODELS, modelForFeature, transcriptionModel }
