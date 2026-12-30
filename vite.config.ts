import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import zlib from 'node:zlib'
import type { IncomingMessage } from 'node:http'

// 本地开发：Agnes 国际站 apihub.agnes-ai.com 直连会被重置或超时。
// 仅这个主机经本机已开启的 Clash（127.0.0.1:7897）转发。国内站 api.agnes-ai.cn 和其他上游仍直连。
// 这段只挂在 Vite 本地 /api/proxy 上，不进入 Cloudflare Pages 的生产代理。
const CLASH_PROXY_HOST = '127.0.0.1'
const CLASH_PROXY_PORT = 7897
const AGNES_INTERNATIONAL_HOST = 'apihub.agnes-ai.com'

function openClashTunnel(hostname: string, port: number): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const connectReq = http.request({
      host: CLASH_PROXY_HOST,
      port: CLASH_PROXY_PORT,
      method: 'CONNECT',
      path: hostname + ':' + port,
      headers: { Host: hostname + ':' + port },
    })
    connectReq.setTimeout(15000, () => {
      connectReq.destroy()
      reject(new Error('Clash proxy CONNECT timeout'))
    })
    connectReq.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        reject(new Error('Clash proxy CONNECT failed: ' + (res.statusCode ?? 'unknown')))
        return
      }
      if (head.length > 0) socket.unshift(head)
      const secure = tls.connect({ socket, servername: hostname })
      secure.once('secureConnect', () => resolve(secure))
      secure.once('error', reject)
    })
    connectReq.once('response', (res) => {
      reject(new Error('Clash proxy CONNECT failed: ' + (res.statusCode ?? 'unknown')))
    })
    connectReq.once('error', reject)
    connectReq.end()
  })
}

class ClashHttpsAgent extends https.Agent {
  createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: tls.TLSSocket) => void,
  ): undefined {
    const hostname = String(options.hostname || options.host || '')
    const port = Number(options.port) || 443
    openClashTunnel(hostname, port).then(
      (socket) => callback?.(null, socket),
      (err: Error) => callback?.(err, undefined as unknown as tls.TLSSocket),
    )
    return undefined
  }
}

const clashAgent = new ClashHttpsAgent({ keepAlive: false })

async function bodyToBuffer(body: RequestInit['body']): Promise<Buffer | undefined> {
  if (body == null) return undefined
  if (typeof body === 'string') return Buffer.from(body)
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  return Buffer.from(await new Response(body as ConstructorParameters<typeof Response>[0]).arrayBuffer())
}

function readDecodedBody(res: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    res.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    res.on('end', () => {
      const raw = Buffer.concat(chunks)
      const encoding = String(res.headers['content-encoding'] || '').toLowerCase()
      try {
        if (!encoding || encoding === 'identity') resolve(raw)
        else if (encoding === 'gzip') resolve(zlib.gunzipSync(raw))
        else if (encoding === 'deflate') resolve(zlib.inflateSync(raw))
        else if (encoding === 'br') resolve(zlib.brotliDecompressSync(raw))
        else resolve(raw)
      } catch (err) {
        reject(err)
      }
    })
    res.on('error', reject)
  })
}

async function fetchViaClash(url: string, init?: RequestInit): Promise<Response> {
  const target = new URL(url)
  const headers = new Headers(init?.headers)
  if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'identity')
  const headerRecord: Record<string, string> = {}
  headers.forEach((value, key) => {
    headerRecord[key] = value
  })
  const method = init?.method || 'GET'
  const payload = method === 'GET' || method === 'HEAD' ? undefined : await bodyToBuffer(init?.body ?? null)
  if (payload) headerRecord['content-length'] = String(payload.length)

  const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = https.request({
      hostname: target.hostname,
      port: target.port || 443,
      path: target.pathname + target.search,
      method,
      headers: headerRecord,
      agent: clashAgent,
    }, resolve)
    req.once('error', reject)
    if (payload && payload.length > 0) req.write(payload)
    req.end()
  })

  const status = upstream.statusCode || 502
  const responseHeaders = new Headers()
  for (const [key, value] of Object.entries(upstream.headers)) {
    if (value == null || key === 'content-encoding' || key === 'content-length' || key === 'transfer-encoding') continue
    if (Array.isArray(value)) {
      for (const item of value) responseHeaders.append(key, item)
    } else {
      responseHeaders.set(key, value)
    }
  }
  if (status === 204 || status === 304 || method === 'HEAD') {
    upstream.resume()
    return new Response(null, { status, statusText: upstream.statusMessage, headers: responseHeaders })
  }
  const bytes = await readDecodedBody(upstream)
  return new Response(new Uint8Array(bytes), { status, statusText: upstream.statusMessage, headers: responseHeaders })
}

const localUpstreamFetch: typeof fetch = (input, init) => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (new URL(href).hostname.toLowerCase() === AGNES_INTERNATIONAL_HOST) return fetchViaClash(href, init)
  return fetch(input, init)
}
import { GalleryRepository } from './functions/mcp/galleryStore.ts'
import { handleMcpRequest } from './functions/mcp/server.ts'
import { handleProxy as forwardProxy } from './functions/api/proxy.ts'
import path from 'node:path'
import { Readable } from 'node:stream'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const MIME: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
}

// 开发与预览时：
// 1. 直接挂载仓库根目录下的 data/、thumbs/、img/，避免拷贝 6.8 GB 素材
// 2. 提供 /api/proxy 同源转发接口，解决 DashScope (Qwen) / 火山方舟 (Doubao) 官方接口的浏览器 CORS 限制
function localAssetsAndProxyPlugin(): Plugin {
  const rootDir = import.meta.dirname
  const prefixes = ['/data/', '/thumbs/', '/img/', '/og-cover.jpg', '/robots.txt', '/sitemap.xml']
  const localMcpRepo = new GalleryRepository({
    async loadJson<T>(assetPath: string): Promise<T> {
      const clean = assetPath.replace(/^\/+/, '')
      const full = path.resolve(rootDir, clean)
      if (!full.startsWith(rootDir + path.sep)) throw new Error(`Invalid asset path: ${assetPath}`)
      return JSON.parse(await fs.promises.readFile(full, 'utf8')) as T
    },
    async loadAssetBytes(assetPath: string) {
      const clean = assetPath.replace(/^\/+/, '')
      const full = path.resolve(rootDir, clean)
      if (!full.startsWith(rootDir + path.sep) || !fs.existsSync(full)) return null
      const stat = await fs.promises.stat(full)
      if (!stat.isFile() || stat.size > 256 * 1024) return null
      const ext = path.extname(full).toLowerCase()
      return {
        bytes: new Uint8Array(await fs.promises.readFile(full)),
        mimeType: MIME[ext] || 'application/octet-stream',
      }
    },
  })

  const handleLocalMcp = async (req: any, res: any) => {
    try {
      const method = req.method || 'POST'
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(key, value)
      }
      const host = req.headers.host || 'localhost:5173'
      const body = method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || method === 'DELETE'
        ? undefined
        : (Readable.toWeb(req) as ReadableStream<Uint8Array>)
      const request = new Request(`http://${host}${req.url || '/mcp'}`, {
        method,
        headers,
        body,
        ...(body ? { duplex: 'half' } : {}),
      } as RequestInit)
      const upstream = await handleMcpRequest({
        request,
        repo: localMcpRepo,
        publicOrigin: process.env.MCP_PUBLIC_ORIGIN || `http://${host}`,
      })
      res.statusCode = upstream.status
      upstream.headers.forEach((value, key) => res.setHeader(key, value))
      res.end(Buffer.from(await upstream.arrayBuffer()))
    } catch (err: any) {
      res.statusCode = 500
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: err?.message || 'MCP error' } }))
    }
  }

  const handleProxy = async (req: any, res: any) => {
    try {
      const method = req.method || 'POST'
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(key, value)
      }
      // Share production validation, body limits, redirects and response headers.
      const body = method === 'GET' || method === 'HEAD' ? undefined : Readable.toWeb(req) as ReadableStream<Uint8Array>
      const request = new Request('http://localhost/api/proxy', {
        method, headers, body, ...(body ? { duplex: 'half' } : {}),
      } as RequestInit)
      const upstream = await forwardProxy({ request, env: { PROXY_ALLOWED_ORIGINS: process.env.PROXY_ALLOWED_ORIGINS }, fetchImpl: localUpstreamFetch })
      res.statusCode = upstream.status
      upstream.headers.forEach((value, key) => res.setHeader(key, value))
      res.end(Buffer.from(await upstream.arrayBuffer()))
    } catch (err: any) {
      res.statusCode = 502
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ error: { message: err?.message || 'Proxy request failed' } }))
    }
  }

  const serve = (req: any, res: any, next: any) => {
    const rawUrl = (req.url || '').split('?')[0]
    if (rawUrl === '/mcp' || rawUrl === '/api/mcp') {
      void handleLocalMcp(req, res)
      return
    }
    if (rawUrl === '/api/proxy') {
      void handleProxy(req, res)
      return
    }
    const decoded = decodeURIComponent(rawUrl)
    if (!prefixes.some((p) => decoded === p || decoded.startsWith(p))) {
      return next()
    }
    const filePath = path.join(rootDir, decoded)
    if (!filePath.startsWith(rootDir + path.sep) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.statusCode = 404
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.end('Asset not found')
      return
    }
    const ext = path.extname(filePath).toLowerCase()
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream')
    res.setHeader('Cache-Control', ext === '.json' ? 'no-cache' : 'public, max-age=3600')
    fs.createReadStream(filePath).pipe(res)
  }

  return {
    name: 'local-assets-and-proxy-plugin',
    configureServer(server) {
      server.middlewares.use(serve)
    },
    configurePreviewServer(server) {
      server.middlewares.use(serve)
    },
  }
}

// 本地 ComfyUI 同源代理：浏览器请求 /comfy/* → ComfyUI（默认 Desktop 端口 8000）
// 这样无需修改 ComfyUI 的 --enable-cors-header 白名单。可用环境变量 COMFYUI_URL 指定其他地址。
const COMFYUI_URL = process.env.COMFYUI_URL || 'http://127.0.0.1:8000'
const comfyProxy = {
  '/comfy': {
    target: COMFYUI_URL,
    changeOrigin: true,
    ws: true,
    rewrite: (p: string) => p.replace(/^\/comfy/, '') || '/',
    configure: (proxy: any) => {
      // ComfyUI 对带 Origin 的跨源请求做校验，代理转发时去掉浏览器 Origin，按同源请求处理
      proxy.on('proxyReq', (proxyReq: any) => proxyReq.removeHeader('origin'))
      proxy.on('proxyReqWs', (proxyReq: any) => proxyReq.removeHeader('origin'))
    },
  },
}

export default defineConfig({
  publicDir: false,
  plugins: [
    localAssetsAndProxyPlugin(),
    tanstackRouter({ target: 'react', autoCodeSplitting: true }),
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: { '@': path.resolve(import.meta.dirname, './src') },
  },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react-vendor', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            { name: 'tanstack-vendor', test: /node_modules[\\/]@tanstack[\\/]/ },
            { name: 'ui-vendor', test: /node_modules[\\/](radix-ui|@radix-ui|lucide-react|sonner)[\\/]/ },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: comfyProxy,
  },
  preview: {
    proxy: comfyProxy,
  },
})
