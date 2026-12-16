const fs = require('fs')
const crypto = require('node:crypto')
const { assertExternalServiceAllowed } = require('./localTestSafety')

function parseMp4DurationSeconds(buffer) {
  for (let offset = 0; offset + 32 <= buffer.length; offset++) {
    if (buffer.toString('ascii', offset + 4, offset + 8) !== 'mvhd') continue
    const version = buffer[offset + 8]
    if (version === 0 && offset + 28 <= buffer.length) {
      const timescale = buffer.readUInt32BE(offset + 20)
      const duration = buffer.readUInt32BE(offset + 24)
      if (timescale > 0) return duration / timescale
    }
    if (version === 1 && offset + 40 <= buffer.length) {
      const timescale = buffer.readUInt32BE(offset + 28)
      const duration = Number(buffer.readBigUInt64BE(offset + 32))
      if (timescale > 0 && Number.isFinite(duration)) return duration / timescale
    }
  }
  return null
}

function readEbmlVint(buffer, offset) {
  const first = buffer[offset]
  if (!first) return null
  let mask = 0x80
  let length = 1
  while (length <= 8 && !(first & mask)) { mask >>= 1; length += 1 }
  if (length > 8 || offset + length > buffer.length) return null
  let value = BigInt(first & (mask - 1))
  for (let i = 1; i < length; i++) value = (value << 8n) | BigInt(buffer[offset + i])
  return { length, value: Number(value) }
}

function parseWebmDurationSeconds(buffer) {
  let timecodeScale = 1_000_000
  let duration = null
  for (let offset = 0; offset + 5 < buffer.length; offset++) {
    if (buffer[offset] === 0x2a && buffer[offset + 1] === 0xd7 && buffer[offset + 2] === 0xb1) {
      const size = readEbmlVint(buffer, offset + 3)
      if (!size || size.value < 1 || size.value > 8 || offset + 3 + size.length + size.value > buffer.length) continue
      let scale = 0
      const start = offset + 3 + size.length
      for (let i = 0; i < size.value; i++) scale = scale * 256 + buffer[start + i]
      if (Number.isFinite(scale) && scale > 0) timecodeScale = scale
    }
    if (buffer[offset] === 0x44 && buffer[offset + 1] === 0x89) {
      const size = readEbmlVint(buffer, offset + 2)
      if (!size || ![4, 8].includes(size.value) || offset + 2 + size.length + size.value > buffer.length) continue
      const start = offset + 2 + size.length
      duration = size.value === 4 ? buffer.readFloatBE(start) : buffer.readDoubleBE(start)
    }
  }
  const seconds = duration === null ? null : duration * timecodeScale / 1_000_000_000
  return Number.isFinite(seconds) ? seconds : null
}

function decodificaAudio(audioBase64) {
  if (typeof audioBase64 !== 'string' || audioBase64.length < 16 || audioBase64.length > 11_200_000 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(audioBase64)) {
    throw Object.assign(new Error('Invalid audio payload'), { status: 400, userMessage: 'Registrazione audio non valida o troppo grande.' })
  }
  const buffer = Buffer.from(audioBase64, 'base64')
  if (buffer.length < 64 || buffer.length > 8 * 1024 * 1024) {
    throw Object.assign(new Error('Invalid audio size'), { status: 400, userMessage: 'La registrazione deve essere più breve o più leggera.' })
  }
  const durationSeconds = parseMp4DurationSeconds(buffer) ?? parseWebmDurationSeconds(buffer)
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 900) {
    throw Object.assign(new Error('Audio duration unavailable or too long'), { status: 400, userMessage: 'Durata audio non valida. Registra un messaggio di massimo 15 minuti.' })
  }
  const extension = buffer.subarray(0, 4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3])) ? 'webm' : 'm4a'
  return { buffer, durationSeconds: Math.ceil(durationSeconds), extension }
}

const { transcriptionModel } = require('./aiModelRouting')

async function trascriviAudioBase64(audioBase64, model = transcriptionModel()) {
  assertExternalServiceAllowed('ai')
  const { buffer, durationSeconds, extension } = decodificaAudio(audioBase64)
  const tempPath = `/tmp/previcloud_audio_${crypto.randomUUID()}.${extension}`
  fs.writeFileSync(tempPath, buffer)

  try {
    const { default: OpenAI } = require('openai')
    const openaiClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
    const trascrizione = await openaiClient.audio.transcriptions.create({
      file: fs.createReadStream(tempPath),
      model,
      language: 'it',
      ...(model === 'whisper-1' ? { response_format: 'verbose_json' } : {}),
    })

    return { text: trascrizione.text, model, durationSeconds: Number.isFinite(trascrizione.duration) ? Math.ceil(trascrizione.duration) : durationSeconds }
  } finally {
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
  }
}

module.exports = { trascriviAudioBase64, decodificaAudio, parseMp4DurationSeconds, parseWebmDurationSeconds, readEbmlVint }
