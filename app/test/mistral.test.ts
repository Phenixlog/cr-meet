import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Catalog, Hardware } from '@yogurt/picker'
import bundled from '../../catalog/catalog.json'
import { contextBias, createMistralTranscriber, loadEnvFiles, MistralEngine, MistralError, parseEnv, streamText, THINKING_ROOM } from '../src/main/mistral'
import { FakeEngine } from '../src/main/notes/fake'
import { MISTRAL_ASR, MISTRAL_LLM, SetupController } from '../src/main/setup'
import { fakeDownloadDeps } from '../src/main/fake'
import type { Chunk } from '../src/main/asr/chunker'

const sse = (pieces: string[]) => new ReadableStream<Uint8Array>({
  start(c) {
    const enc = new TextEncoder()
    for (const p of pieces) c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`))
    c.enqueue(enc.encode('data: [DONE]\n\n'))
    c.close()
  },
})
const chunk = (startMs = 10_000, seconds = 2): Chunk => ({ track: 'them', startMs, samples: new Float32Array(16000 * seconds) })

describe('env files', () => {
  it('reads KEY=value lines, skipping comments and quotes', () => {
    expect(parseEnv('# a comment\nMISTRAL_API_KEY=abc123\n\nQUOTED="x y"\nBAD\n')).toEqual({ MISTRAL_API_KEY: 'abc123', QUOTED: 'x y' })
  })
  it('fills only what is unset or empty, .env.local first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yogurt-env-'))
    writeFileSync(join(dir, '.env.local'), 'MISTRAL_API_KEY=local\nOTHER=1\n')
    writeFileSync(join(dir, '.env'), 'MISTRAL_API_KEY=shared\n')
    const env: NodeJS.ProcessEnv = { MISTRAL_API_KEY: '', OTHER: 'kept' }
    expect(loadEnvFiles([dir], env)).toHaveLength(2)
    expect(env).toEqual({ MISTRAL_API_KEY: 'local', OTHER: 'kept' })
  })
})

describe('MistralEngine', () => {
  it('streams the answer token by token and sends the conversation as is', async () => {
    const fetchFn = vi.fn(async () => new Response(sse(['Bon', 'jour', ' Marc'])))
    const engine = new MistralEngine(new FakeEngine(), { key: () => 'k', fetchFn: fetchFn as unknown as typeof fetch })
    const seen: string[] = []
    const all = await engine.chat({ messages: [{ role: 'user', content: 'Résume' }], maxTokens: 500, temperature: 0.2 }, (t) => seen.push(t))
    expect(all).toBe('Bonjour Marc')
    expect(seen).toEqual(['Bon', 'jour', ' Marc'])
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.mistral.ai/v1/chat/completions')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer k')
    // Mistral Large 4 thinks first, and that counts against max_tokens: room is added on top of the answer's budget
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'mistral-large-latest', stream: true, reasoning_effort: 'low', max_tokens: 500 + THINKING_ROOM, temperature: 0.2, messages: [{ role: 'user', content: 'Résume' }] })
  })
  it('sends no reasoning settings to a model that does not reason', async () => {
    const fetchFn = vi.fn(async () => new Response(sse(['ok'])))
    vi.stubEnv('MISTRAL_CHAT_MODEL', 'mistral-medium-latest')
    try {
      await new MistralEngine(new FakeEngine(), { key: () => 'k', fetchFn: fetchFn as unknown as typeof fetch }).chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 }, () => {})
      const body = JSON.parse((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)
      expect(body.reasoning_effort).toBeUndefined()
      expect(body.max_tokens).toBe(100)
    } finally { vi.unstubAllEnvs() }
  })
  it('has nothing to load and a big context', async () => {
    const engine = new MistralEngine(new FakeEngine(), { key: () => 'k' })
    expect((await engine.load('x', 32_768, 8192)).contextSize).toBe(128_000)
    expect(await engine.preload([])).toBe(0)
  })
  it('tries a 429 again, and reports any other refusal with its message', async () => {
    vi.useFakeTimers()
    try {
      const fetchFn = vi.fn()
        .mockResolvedValueOnce(new Response('slow down', { status: 429 }))
        .mockResolvedValueOnce(new Response(sse(['ok'])))
      const engine = new MistralEngine(new FakeEngine(), { key: () => 'k', fetchFn })
      const p = engine.chat({ messages: [{ role: 'user', content: 'x' }] }, () => {})
      await vi.advanceTimersByTimeAsync(1000)
      expect(await p).toBe('ok')
      const refused = new MistralEngine(new FakeEngine(), { key: () => 'k', fetchFn: vi.fn(async () => new Response('Unauthorized', { status: 401 })) })
      await expect(refused.chat({ messages: [{ role: 'user', content: 'x' }] }, () => {})).rejects.toBeInstanceOf(MistralError)
    } finally { vi.useRealTimers() }
  })
  it('refuses to run without a key', async () => {
    const engine = new MistralEngine(new FakeEngine(), { key: () => undefined })
    await expect(engine.chat({ messages: [{ role: 'user', content: 'x' }] }, () => {})).rejects.toThrow('MISTRAL_API_KEY')
  })
  it('hands embeddings to the local engine', async () => {
    const local = new FakeEngine()
    const spy = vi.spyOn(local, 'embed').mockResolvedValue([[1, 2]])
    expect(await new MistralEngine(local, { key: () => 'k' }).embed('m', ['a'])).toEqual([[1, 2]])
    expect(spy).toHaveBeenCalledWith('m', ['a'])
  })
  it('keeps only the text parts of a reasoning answer', async () => {
    const enc = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({ start(c) {
      c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: [{ type: 'thinking', thinking: [] }, { type: 'text', text: 'Oui' }] } }] })}\n`))
      c.close()
    } })
    const out: string[] = []
    for await (const t of streamText(body)) out.push(t)
    expect(out).toEqual(['Oui'])
  })
})

describe('Voxtral transcription', () => {
  const answer = { text: 'Bonjour Marc. Julie envoie le devis.', language: 'fr', segments: [{ text: ' Bonjour Marc.', start: 0.1, end: 1.2 }, { text: ' Julie envoie le devis.', start: 1.3, end: 1.9 }] }
  it('puts Voxtral segments on meeting time and sends the meeting words as context bias', async () => {
    const fetchFn = vi.fn(async () => Response.json(answer))
    const heard: Array<[string, number]> = []
    const t = createMistralTranscriber({ key: () => 'k', fetchFn: fetchFn as unknown as typeof fetch, language: () => 'fr',
      words: () => ({ title: 'Point', names: ['Julie', 'Marc'], companies: ['Alohria'], jargon: ['Voxtral'] }), onLanguage: (_t, l, n) => heard.push([l, n]) })
    const lines = await t(chunk())
    expect(lines).toEqual([
      { track: 'them', startMs: 10_100, endMs: 11_200, text: 'Bonjour Marc.' },
      { track: 'them', startMs: 11_300, endMs: 11_900, text: 'Julie envoie le devis.' },
    ])
    const form = (fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as FormData
    expect(form.get('model')).toBe('voxtral-small-transcribe-3')
    expect(form.get('language')).toBe('fr')
    expect(form.getAll('context_bias')).toEqual(['Julie', 'Marc', 'Alohria', 'Voxtral'])
    expect(form.getAll('timestamp_granularities')).toEqual(['segment'])
    expect(heard).toEqual([['fr', 35]])
  })
  it('leaves the language open in multi-language mode and skips partials (no call)', async () => {
    const fetchFn = vi.fn(async () => Response.json({ ...answer, language: null }))
    const t = createMistralTranscriber({ key: () => 'k', fetchFn: fetchFn as unknown as typeof fetch, language: () => undefined })
    expect(await t(chunk(), { partial: true })).toEqual([])
    expect(fetchFn).not.toHaveBeenCalled()
    await t(chunk())
    expect(((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as FormData).has('language')).toBe(false)
  })
  it('falls back to the whole text when no segments come back', async () => {
    const fetchFn = vi.fn(async () => Response.json({ text: 'Merci à tous.', segments: [] }))
    const lines = await createMistralTranscriber({ key: () => 'k', fetchFn: fetchFn as unknown as typeof fetch })(chunk(0, 3))
    expect(lines).toEqual([{ track: 'them', startMs: 0, endMs: 3000, text: 'Merci à tous.' }])
  })
  it('caps the bias list and drops duplicates', () => {
    expect(contextBias({ title: '', names: ['A', 'A', ' '], companies: ['B'] })).toEqual(['A', 'B'])
    expect(contextBias(undefined)).toEqual([])
  })
})

describe('setup with Mistral', () => {
  it('is ready at once and downloads only the embedding model', async () => {
    const asked: string[] = []
    const inner = fakeDownloadDeps({ stepMs: 0 })
    const hw: Hardware = { os: 'darwin', arch: 'arm64', cpuModel: 'Apple M5', totalRamGB: 17.2, freeDiskGB: 500, gpu: { kind: 'unified', name: 'Apple M5', vramGB: 0 } }
    const c = new SetupController({ getHardware: async () => hw, getCatalog: async () => bundled as unknown as Catalog, modelsDir: mkdtempSync(join(tmpdir(), 'yogurt-mistral-')),
      download: { ...inner, download: async (url, ...rest) => { asked.push(url); return inner.download(url, ...rest) } }, sha256Override: 'FAKE', mistral: () => true })
    const notes = vi.fn()
    c.onNotesModel(notes)
    await c.start()
    expect(c.state.phase).toBe('ready')
    expect(c.installed()?.asr).toBe(MISTRAL_ASR)
    expect(c.notesPath()).toBe(MISTRAL_LLM)
    expect(notes).toHaveBeenCalled()
    await vi.waitFor(() => expect(c.installed()?.embed).toBeTruthy())
    expect(asked).toEqual([(bundled as unknown as Catalog).embedding.url])
  })
})
