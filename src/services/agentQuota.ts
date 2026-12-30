import type { ApiConfig } from '@/types/gallery'

const AGENT_PUBLIC_ORIGIN = 'https://ai-pose-gallery.anhao.app'
const BROKEN_GALLERY_HOSTS = new Set([
  'ai-pose-gallery.pages.dev',
  'ai-portrait-gallery.pages.dev',
  'ai-costume-gallery.pages.dev',
  'ai-pose-depth-gallery.pages.dev',
])

/**
 * Agent 开发额度默认模型 qwen-image-3.0-pro 的提示词上限：4,500 Token。
 * 本地没有对应的 Qwen 分词器，由服务端按 Token 判断，超过 4,500 Token 时拒绝请求。
 */
export const AGENT_PROMPT_TOKEN_LIMIT = 4500

/**
 * 角色卡创作台使用 Agent 开发额度做文生图（bailian_image_gen）时，按模板目标画幅发送的横版尺寸。
 * 不传覆盖值时，Agent 额度仍使用配置里的 qwenParams.size。
 */
export function characterSheetAgentSize(aspectRatio: '3:2' | '16:9' | '4:3'): string {
  switch (aspectRatio) {
    case '16:9':
      return '1664*928'
    case '4:3':
      return '1472*1104'
    default:
      return '1584*1056'
  }
}

export function agentMcpEndpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '') || 'https://dashscope.aliyuncs.com'
  if (base.includes('/api/v1/mcps/')) return base
  return `${base.replace(/\/api\/v1$/, '')}/api/v1/mcps/TextGenerateImage/mcp`
}

export function resolveAgentApiKey(config: ApiConfig): string {
  return config.providers.agent.apiKey.trim() || config.providers.qwen.apiKey.trim()
}

/** 图库参考图映射到当前可访问的公开图库地址。本地图（data:/blob:）不在这里处理，见 toAgentReferenceImage。 */
export function toAgentPublicImageUrl(src: string): string {
  const value = src.trim()
  if (!value) throw new Error('[Agent] 参考图地址为空')
  if (/^https?:\/\//i.test(value)) {
    const url = new URL(value)
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
      return `${publicGalleryOrigin()}${url.pathname}`
    }
    if (BROKEN_GALLERY_HOSTS.has(url.hostname)) {
      return `${AGENT_PUBLIC_ORIGIN}${url.pathname}`
    }
    return value
  }
  return `${publicGalleryOrigin()}/${value.replace(/^\/+/, '')}`
}


// 接口说明：参考图格式 JPG、JPEG、PNG、BMP、TIFF、WEBP，边长 384–3072，单张不超过 10MB。
const AGENT_IMAGE_MIN_SIDE = 384
const AGENT_IMAGE_MAX_SIDE = 3072
const AGENT_IMAGE_MAX_BYTES = 10 * 1024 * 1024
const AGENT_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/bmp', 'image/tiff', 'image/webp'])

function isAgentLocalSource(value: string): boolean {
  return /^data:/i.test(value) || /^blob:/i.test(value)
}

function parseDataUrl(value: string): { mime: string; base64: boolean; payload: string } | null {
  const match = value.match(/^data:([^;,]*)((?:;[^,]*)?),(.*)$/is)
  if (!match) return null
  const params = match[2].toLowerCase()
  return { mime: match[1].toLowerCase() || 'text/plain', base64: params.split(';').includes('base64'), payload: match[3] }
}

function base64ByteLength(payload: string): number {
  const clean = payload.replace(/\s/g, '')
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding)
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

async function blobUrlToDataUrl(src: string): Promise<string> {
  let blob: Blob
  try {
    const response = await fetch(src)
    blob = await response.blob()
  } catch {
    throw new Error('[Agent] 读取本地参考图失败，请重新上传这张图片。')
  }
  const mime = blob.type || 'application/octet-stream'
  return 'data:' + mime + ';base64,' + bytesToBase64(new Uint8Array(await blob.arrayBuffer()))
}

function loadAgentImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('[Agent] 本地参考图无法解码，请换用 JPG、PNG 或 WEBP 图片。'))
    img.src = src
  })
}

/** 把本地图整理成接口接受的 Base64：格式不支持、边长超出 384–3072 或超过 10MB 时用画布重绘。 */
async function normalizeAgentLocalImage(dataUrl: string): Promise<string> {
  const parsed = parseDataUrl(dataUrl)
  if (!parsed) throw new Error('[Agent] 本地参考图格式无法识别，请重新上传这张图片。')
  const supported = parsed.base64 && AGENT_IMAGE_MIMES.has(parsed.mime)
  const bytes = parsed.base64 ? base64ByteLength(parsed.payload) : Number.POSITIVE_INFINITY
  const normalized = supported ? 'data:' + (parsed.mime === 'image/jpg' ? 'image/jpeg' : parsed.mime) + ';base64,' + parsed.payload.replace(/\s/g, '') : dataUrl

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    if (!supported) throw new Error('[Agent] 本地参考图需要转换成 JPG 或 PNG 后才能提交。')
    return normalized
  }

  let img: HTMLImageElement
  try {
    img = await loadAgentImage(dataUrl)
  } catch (err) {
    // 浏览器不一定能解码 BMP、TIFF；格式和大小都合规时按原样提交，交给接口判断
    if (supported && bytes <= AGENT_IMAGE_MAX_BYTES) return normalized
    throw err
  }
  const width = img.naturalWidth || img.width
  const height = img.naturalHeight || img.height
  if (!width || !height) throw new Error('[Agent] 本地参考图无法解码，请换用 JPG、PNG 或 WEBP 图片。')
  const longest = Math.max(width, height)
  const shortest = Math.min(width, height)
  const fitsSides = shortest >= AGENT_IMAGE_MIN_SIDE && longest <= AGENT_IMAGE_MAX_SIDE
  if (supported && fitsSides && bytes <= AGENT_IMAGE_MAX_BYTES) return normalized

  let scale = 1
  if (longest > AGENT_IMAGE_MAX_SIDE) scale = AGENT_IMAGE_MAX_SIDE / longest
  if (shortest * scale < AGENT_IMAGE_MIN_SIDE) scale = AGENT_IMAGE_MIN_SIDE / shortest
  if (longest * scale > AGENT_IMAGE_MAX_SIDE) scale = AGENT_IMAGE_MAX_SIDE / longest
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('[Agent] 浏览器无法处理本地参考图。')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)

  const keepPng = supported && parsed.mime === 'image/png' && bytes <= AGENT_IMAGE_MAX_BYTES
  if (keepPng) {
    const png = canvas.toDataURL('image/png')
    if (base64ByteLength(png.slice(png.indexOf(',') + 1)) <= AGENT_IMAGE_MAX_BYTES) return png
  }
  for (const quality of [0.92, 0.85, 0.75, 0.6]) {
    const jpeg = canvas.toDataURL('image/jpeg', quality)
    if (base64ByteLength(jpeg.slice(jpeg.indexOf(',') + 1)) <= AGENT_IMAGE_MAX_BYTES) return jpeg
  }
  throw new Error('[Agent] 本地参考图压缩后仍超过 10MB，请换一张更小的图片。')
}

/**
 * Agent 额度的参考图：图库图片继续用公开地址；上传的本地图、blob 地址和拼图转成 Base64 data URL。
 * 编辑和融合工具都接受 data:{mime};base64,{data} 形式。
 */
export async function toAgentReferenceImage(src: string): Promise<string> {
  const value = src.trim()
  if (!value) throw new Error('[Agent] 参考图地址为空')
  if (!isAgentLocalSource(value)) return toAgentPublicImageUrl(value)
  const dataUrl = /^blob:/i.test(value) ? await blobUrlToDataUrl(value) : value
  return normalizeAgentLocalImage(dataUrl)
}

function publicGalleryOrigin(): string {
  if (
    typeof window !== 'undefined' &&
    window.location.protocol === 'https:' &&
    !['localhost', '127.0.0.1'].includes(window.location.hostname)
  ) {
    return window.location.origin
  }
  return AGENT_PUBLIC_ORIGIN
}

export function buildAgentToolCall(prompt: string, imageUrls: string[], options: {
  size?: string
  negativePrompt?: string
  promptExtend?: boolean
}): { tool: string; arguments: Record<string, unknown> } {
  const text = prompt.trim()
  if (!text) throw new Error('[Agent] 提示词不能为空')
  const negative = options.negativePrompt?.trim()
  if (imageUrls.length === 0) {
    return {
      tool: 'bailian_image_gen',
      arguments: {
        prompt: text,
        n: 1,
        ...(options.size ? { size: options.size } : {}),
        ...(negative ? { negative_prompt: negative } : {}),
        ...(typeof options.promptExtend === 'boolean' ? { prompt_extend: options.promptExtend } : {}),
      },
    }
  }
  if (imageUrls.length === 1) {
    return {
      tool: 'bailian_image_edit',
      arguments: {
        prompt: text,
        image_url: imageUrls[0],
        ...(negative ? { negative_prompt: negative } : {}),
      },
    }
  }
  return {
    tool: 'bailian_image_fusion',
    arguments: {
      prompt: text,
      image_urls: imageUrls,
      ...(negative ? { negative_prompt: negative } : {}),
    },
  }
}

function parseMcpBody(text: string): any {
  const trimmed = text.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return JSON.parse(trimmed)
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
  if (!dataLines.length) throw new Error('[Agent] 接口返回了无法解析的内容')
  return JSON.parse(dataLines[dataLines.length - 1])
}

function collectImage(node: unknown, found: string[], depth = 0): void {
  if (depth > 8 || node == null || found.length) return
  if (typeof node === 'string') {
    const text = node.trim()
    if (text.startsWith('data:image/')) {
      found.push(text)
      return
    }
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        collectImage(JSON.parse(text), found, depth + 1)
        return
      } catch {
        // continue with URL scan
      }
    }
    const match = text.match(/https?:\/\/[^\s"'<>)\\]+/i)
    if (match) found.push(match[0])
    return
  }
  if (Array.isArray(node)) {
    for (const item of node) collectImage(item, found, depth + 1)
    return
  }
  if (typeof node !== 'object') return
  const record = node as Record<string, unknown>
  if (record.type === 'image' && typeof record.data === 'string') {
    const mime = typeof record.mimeType === 'string' ? record.mimeType : 'image/png'
    found.push(`data:${mime};base64,${record.data}`)
    return
  }
  if (typeof record.image === 'string') {
    collectImage(record.image, found, depth + 1)
    if (found.length) return
  }
  for (const value of Object.values(record)) collectImage(value, found, depth + 1)
}

export function extractAgentImage(payload: any): string | null {
  const result = payload?.result ?? payload
  if (result?.isError === true) return null
  const found: string[] = []
  collectImage(result?.structuredContent, found)
  if (!found.length) collectImage(result?.content, found)
  if (!found.length) collectImage(result, found)
  return found[0] ?? null
}

export function agentErrorMessage(payload: any, status: number): string {
  const result = payload?.result ?? payload
  const contentText = Array.isArray(result?.content)
    ? result.content.map((item: any) => (typeof item?.text === 'string' ? item.text : '')).filter(Boolean).join(' ')
    : ''
  return (
    contentText ||
    payload?.error?.message ||
    payload?.message ||
    `请求失败 (HTTP ${status})`
  )
}

export async function generateWithAgentQuota(params: {
  config: ApiConfig
  prompt: string
  referenceSources: string[]
  /** 可选尺寸覆盖，仅文生图 bailian_image_gen 会发送；省略时沿用 config.qwenParams.size */
  size?: string
  signal?: AbortSignal
  fetchImpl: (targetUrl: string, init: RequestInit, useProxy: boolean) => Promise<Response>
}): Promise<{ imageUrl: string; modelUsed: string; providerUsed: 'agent' }> {
  const { config, prompt, referenceSources, size, signal, fetchImpl } = params
  const apiKey = resolveAgentApiKey(config)
  if (!apiKey) throw new Error('请先配置 Agent 开发额度的 API Key，或先在 Qwen 里保存按量付费 Key')
  if (apiKey.startsWith('sk-sp-')) {
    throw new Error('[Agent] 当前 Key 是 Token Plan 专属 Key，不能调用 Agent 开发额度。请使用按量付费 Key。')
  }

  const imageUrls = await Promise.all(referenceSources.map(toAgentReferenceImage))
  const call = buildAgentToolCall(prompt, imageUrls, {
    size: size ?? config.qwenParams.size,
    negativePrompt: config.qwenParams.negativePrompt,
    promptExtend: config.qwenParams.promptExtend,
  })
  const baseUrl = config.providers.agent.baseUrl.trim() || 'https://dashscope.aliyuncs.com'
  const endpoint = agentMcpEndpoint(baseUrl)
  const response = await fetchImpl(
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: { name: call.tool, arguments: call.arguments },
      }),
      signal,
    },
    config.useProxy,
  )
  const text = await response.text()
  let payload: any = null
  try {
    payload = parseMcpBody(text)
  } catch {
    payload = null
  }
  if (!response.ok || payload?.result?.isError === true || payload?.error) {
    throw new Error(`[Agent] ${agentErrorMessage(payload, response.status)}`)
  }
  const imageUrl = extractAgentImage(payload)
  if (!imageUrl) {
    throw new Error(`[Agent] 接口已响应但未解析到图片输出：${text.slice(0, 260)}`)
  }
  return { imageUrl, modelUsed: call.tool, providerUsed: 'agent' }
}
