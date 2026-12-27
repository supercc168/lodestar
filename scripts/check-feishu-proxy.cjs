// dist keeps the SDK external. Exercise its actual Node resolution before replacing dist.
const { createRequire } = require('node:module')
const http = require('node:http')
const { once } = require('node:events')

async function check() {
  const fromSdk = createRequire(require.resolve('@larksuiteoapi/node-sdk'))
  const axios = fromSdk('axios')
  const pinned = require('../package.json').overrides.axios
  if (pinned && axios.VERSION !== pinned) {
    throw new Error(`SDK resolved axios@${axios.VERSION}, expected ${pinned}`)
  }

  // Both ends are loopback. Stop at CONNECT, before TLS or any API request.
  const proxy = http.createServer((_, res) => res.writeHead(405).end())
  let connected = false
  proxy.on('connect', (req, socket) => {
    connected = req.url === '127.0.0.1:443'
    socket.on('error', () => {})
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  try {
    const response = await axios.get('https://127.0.0.1/', {
      proxy: { protocol: 'http', host: '127.0.0.1', port: proxy.address().port },
      maxRedirects: 0, timeout: 3000, signal: AbortSignal.timeout(4000),
      validateStatus: status => status === 502,
    })
    if (!connected || response.status !== 502) throw new Error('Missing proxy CONNECT')
    console.log(`[feishu] axios@${axios.VERSION} proxy CONNECT OK`)
  } finally {
    proxy.close()
  }
}

check().catch(error => {
  console.error(`[feishu] Proxy check failed: ${error.message}`)
  console.error('Run bun install --frozen-lockfile --ignore-scripts, then bun run check:feishu-proxy before rebuilding.')
  process.exitCode = 1
})
