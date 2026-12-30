import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  AGENT_PROMPT_TOKEN_LIMIT,
  characterSheetAgentSize,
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
  assert.throws(() => buildAgentToolCall('   ', [], {}), /提示词不能为空/)
})

test('long prompts are sent intact for the server to apply the token limit', async () => {
  assert.equal(AGENT_PROMPT_TOKEN_LIMIT, 4500)
  const prompts = [
    '字'.repeat(801),
    '字'.repeat(1501),
    'a'.repeat(4501),
    '这是一段用于生成人物参考图的提示词。'.repeat(200),
    '😀'.repeat(1200),
  ]
  const references = [
    [],
    ['https://example.com/a.webp'],
    ['https://example.com/a.webp', 'https://example.com/b.webp'],
  ]
  for (const prompt of prompts) {
    for (const refs of references) {
      const config = agentConfig(false)
      let body: any = null
      let calls = 0
      await generateWithAgentQuota({
        config,
        prompt,
        referenceSources: refs,
        fetchImpl: async (_url, init) => {
          calls++
          body = JSON.parse(String(init.body))
          return new Response(JSON.stringify({ result: { content: [{ type: 'text', text: 'https://example.com/out.png' }] } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      })
      assert.equal(calls, 1)
      assert.equal(body.params.arguments.prompt, prompt)
      assert.equal('model' in body.params.arguments, false)
      assert.equal('model' in body.params, false)
      assert.equal('model' in body, false)
      assert.equal(config.providers.agent.model, 'auto')
    }
  }
})

test('server token limit error is returned to the caller', async () => {
  let calls = 0
  await assert.rejects(generateWithAgentQuota({
    config: agentConfig(false),
    prompt: '测试提示词',
    referenceSources: [],
    fetchImpl: async () => {
      calls++
      return new Response(JSON.stringify({ error: { message: 'Prompt exceeds 4500 tokens' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })
    },
  }), /Prompt exceeds 4500 tokens/)
  assert.equal(calls, 1)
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

test('character sheet agent sizes are landscape for each template ratio', () => {
  assert.equal(characterSheetAgentSize('3:2'), '1584*1056')
  assert.equal(characterSheetAgentSize('16:9'), '1664*928')
  assert.equal(characterSheetAgentSize('4:3'), '1472*1104')
  for (const ratio of ['3:2', '16:9', '4:3'] as const) {
    const [width, height] = characterSheetAgentSize(ratio).split('*').map(Number)
    assert.ok(width > height, ratio + ' should be landscape')
    // 16:9 使用 Qwen 原生横版尺寸 1664*928（与百炼 Qwen 角色卡分支一致），并非精确 16:9
    if (ratio !== '16:9') {
      const [rw, rh] = ratio.split(':').map(Number)
      assert.equal(width * rh, height * rw, ratio + ' should match the template ratio')
    }
  }
})

async function captureAgentSize(referenceSources: string[], size?: string) {
  const config = agentConfig(false)
  config.qwenParams.size = '1024*1536'
  let body: any = null
  await generateWithAgentQuota({
    config,
    prompt: '测试',
    referenceSources,
    ...(size ? { size } : {}),
    fetchImpl: async (_url, init) => {
      body = JSON.parse(String(init.body))
      return new Response(JSON.stringify({ result: { content: [{ type: 'text', text: 'https://example.com/out.png' }] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  return body
}

test('character sheet override sends the landscape size on text-to-image only', async () => {
  for (const ratio of ['3:2', '16:9', '4:3'] as const) {
    const body = await captureAgentSize([], characterSheetAgentSize(ratio))
    assert.equal(body.params.name, 'bailian_image_gen')
    assert.equal(body.params.arguments.size, characterSheetAgentSize(ratio))
    assert.equal('model' in body.params.arguments, false)
  }
  const edit = await captureAgentSize([PNG_DATA_URL], characterSheetAgentSize('3:2'))
  assert.equal(edit.params.name, 'bailian_image_edit')
  assert.equal('size' in edit.params.arguments, false)
  const fusion = await captureAgentSize([PNG_DATA_URL, 'https://example.com/b.webp'], characterSheetAgentSize('3:2'))
  assert.equal(fusion.params.name, 'bailian_image_fusion')
  assert.equal('size' in fusion.params.arguments, false)
})

test('agent quota keeps config.qwenParams.size when no override is passed', async () => {
  const body = await captureAgentSize([])
  assert.equal(body.params.name, 'bailian_image_gen')
  assert.equal(body.params.arguments.size, '1024*1536')
})

test('character sheet agent branch passes the template size override', () => {
  const source = readFileSync(new URL('../src/services/aiGenerator.ts', import.meta.url), 'utf8')
  const start = source.indexOf('export async function generateCharacterSheetImage')
  const branch = source.slice(start, source.indexOf("const model = pCfg.model === 'custom'", start))
  assert.ok(branch.includes('size: characterSheetAgentSize(aspectRatio)'))
  const studioStart = source.indexOf("if (provider === 'agent') {")
  const studioBranch = source.slice(studioStart, source.indexOf('return generateWithAgentQuota', studioStart) + 400)
  assert.equal(studioBranch.includes('size:'), false)
})
