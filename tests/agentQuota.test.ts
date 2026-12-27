import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildAgentToolCall,
  extractAgentImage,
  generateWithAgentQuota,
  toAgentPublicImageUrl,
  toAgentReferenceImage,
} from '../src/services/agentQuota.ts'
import type { ApiConfig } from '../src/types/gallery.ts'

// 1×1 PNG
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfZwsAAhJLTQAAAABJRU5ErkJggg=='
const PNG_DATA_URL = `data:image/png;base64,${PNG_BASE64}`

test('gallery paths map to the public gallery host', () => {
  assert.equal(
    toAgentPublicImageUrl('img/character/char_004.webp'),
    'https://ai-pose-gallery.anhao.app/img/character/char_004.webp',
  )
  assert.equal(
    toAgentPublicImageUrl('http://localhost:5173/img/costume/AUT-0001.webp'),
    'https://ai-pose-gallery.anhao.app/img/costume/AUT-0001.webp',
  )
  assert.equal(
    toAgentPublicImageUrl('https://ai-pose-gallery.pages.dev/img/character/char_004.webp'),
    'https://ai-pose-gallery.anhao.app/img/character/char_004.webp',
  )
})

test('gallery references stay public URLs', async () => {
  assert.equal(
    await toAgentReferenceImage('img/character/char_004.webp'),
    'https://ai-pose-gallery.anhao.app/img/character/char_004.webp',
  )
  assert.equal(await toAgentReferenceImage('https://example.com/a.webp'), 'https://example.com/a.webp')
})

test('uploaded local images are sent as base64 data URLs', async () => {
  assert.equal(await toAgentReferenceImage(PNG_DATA_URL), PNG_DATA_URL)
  assert.equal(await toAgentReferenceImage('data:image/jpg;base64,abc'), 'data:image/jpeg;base64,abc')
})

test('blob references are converted to base64 data URLs', async () => {
  const blob = new Blob([Uint8Array.from(atob(PNG_BASE64), (c) => c.charCodeAt(0))], { type: 'image/png' })
  const url = URL.createObjectURL(blob)
  try {
    assert.equal(await toAgentReferenceImage(url), PNG_DATA_URL)
  } finally {
    URL.revokeObjectURL(url)
  }
})

test('tool choice follows reference count', () => {
  assert.equal(buildAgentToolCall('画一张', [], {}).tool, 'bailian_image_gen')
  assert.equal(buildAgentToolCall('改图', ['https://example.com/a.webp'], {}).tool, 'bailian_image_edit')
  assert.equal(buildAgentToolCall('融合', ['https://example.com/a.webp', 'https://example.com/b.webp'], {}).tool, 'bailian_image_fusion')
  assert.throws(() => buildAgentToolCall('字'.repeat(801), [], {}), /800/)
})

function agentConfig(sendStitchedSheet: boolean): ApiConfig {
  return {
    sendStitchedSheet,
    useProxy: false,
    providers: {
      agent: { baseUrl: 'https://dashscope.aliyuncs.com', apiKey: 'test-key', model: 'auto', customModel: '' },
      qwen: { baseUrl: '', apiKey: '', model: '', customModel: '' },
    },
    qwenParams: {},
  } as unknown as ApiConfig
}

async function captureAgentRequest(referenceSources: string[], sendStitchedSheet = false) {
  let body: any = null
  const result = await generateWithAgentQuota({
    config: agentConfig(sendStitchedSheet),
    prompt: '测试',
    referenceSources,
    fetchImpl: async (_url, init) => {
      body = JSON.parse(String(init.body))
      return new Response(JSON.stringify({ result: { content: [{ type: 'text', text: 'https://example.com/out.png' }] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  return { body, result }
}

test('one local reference goes to image edit as base64', async () => {
  const { body, result } = await captureAgentRequest([PNG_DATA_URL])
  assert.equal(body.params.name, 'bailian_image_edit')
  assert.equal(body.params.arguments.image_url, PNG_DATA_URL)
  assert.equal(result.imageUrl, 'https://example.com/out.png')
})

test('mixed local and gallery references go to fusion', async () => {
  const { body } = await captureAgentRequest(['img/character/char_004.webp', PNG_DATA_URL])
  assert.equal(body.params.name, 'bailian_image_fusion')
  assert.deepEqual(body.params.arguments.image_urls, [
    'https://ai-pose-gallery.anhao.app/img/character/char_004.webp',
    PNG_DATA_URL,
  ])
})

test('stitched sheet is submitted as base64 instead of being rejected', async () => {
  const sheet = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBD'
  const { body } = await captureAgentRequest(['img/character/char_004.webp', sheet], true)
  assert.equal(body.params.name, 'bailian_image_fusion')
  assert.equal(body.params.arguments.image_urls[1], sheet)
})

test('image url is read from tool content', () => {
  const payload = {
    result: {
      content: [{ type: 'text', text: 'done https://example.com/out.png' }],
    },
  }
  assert.equal(extractAgentImage(payload), 'https://example.com/out.png')
  assert.equal(extractAgentImage({ result: { isError: true, content: [{ type: 'text', text: 'https://example.com/out.png' }] } }), null)
})
