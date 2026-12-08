// Express reads NODE_ENV when the app is created: make it agree with isProd
if (!process.env.NODE_ENV) process.env.NODE_ENV = 'production'

const isProd = process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'prod'

const allowEmailAliases = process.env.ALLOW_EMAIL_ALIASES !== 'false'

// Email links are built from this URL: a missing value would ship dead links
if (isProd && !process.env.APP_URL) {
  console.error('[FATAL] APP_URL is not set in .env - server will not start.')
  process.exit(1)
}

module.exports = { isProd, allowEmailAliases }