const ALLOWED_ORIGINS = [
  'https://previcloud.it',
  'https://www.previcloud.it',
  'https://previcloud-web.vercel.app',
  'http://localhost:1420',
  'http://localhost:3000',
  'tauri://localhost',
  'https://tauri.localhost',
  'http://tauri.localhost',
]

const ALLOWED_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']

function createCorsOptions(isLocalTestEnvironment = () => false) {
  return {
    origin: (origin, callback) => {
      if (!origin) return callback(null, true)
      if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true)
      if (isLocalTestEnvironment() && origin === 'http://127.0.0.1:3000') return callback(null, true)
      callback(new Error(`CORS bloccato: origine non permessa — ${origin}`))
    },
    methods: ALLOWED_METHODS,
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: true,
  }
}

module.exports = { createCorsOptions }
