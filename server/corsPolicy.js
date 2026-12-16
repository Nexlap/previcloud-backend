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

const ALLOWED_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
const ALLOWED_HEADERS = ['Content-Type', 'Authorization', 'Idempotency-Key']

function createCorsOptions(isLocalTestEnvironment = () => false) {
  return {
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
    methods: ALLOWED_METHODS,
    allowedHeaders: ALLOWED_HEADERS,
    credentials: true,
  }
}

module.exports = { createCorsOptions, ALLOWED_METHODS }
