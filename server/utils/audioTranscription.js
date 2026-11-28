const fs = require('fs')
const { assertExternalServiceAllowed } = require('./localTestSafety')

async function trascriviAudioBase64(audioBase64) {
  assertExternalServiceAllowed('ai')
  const buffer = Buffer.from(audioBase64, 'base64')
  const tempPath = `/tmp/audio_${Date.now()}.m4a`
  fs.writeFileSync(tempPath, buffer)

  try {
    const { default: OpenAI } = require('openai')
    const openaiClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
    const trascrizione = await openaiClient.audio.transcriptions.create({
      file: fs.createReadStream(tempPath),
      model: 'whisper-1',
      language: 'it'
    })

    return trascrizione.text
  } finally {
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
  }
}

module.exports = { trascriviAudioBase64 }
