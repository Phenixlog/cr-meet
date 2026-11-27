import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EngineMessage } from '../shared/engine-protocol'
import type { ChatRequest, Engine } from './engine'
import type { Chunk } from './asr/chunker'
import { wavBytes, type Line, type Transcribe } from './asr/transcribe'
import { isPromptEcho, isSubtitleCredit } from './asr/hallucination'
import type { MeetingWords } from './vocab'

/**
 * Mistral in place of the local models: Mistral Large for notes and answers, Voxtral for transcription.
 * On when MISTRAL_API_KEY is set (app/.env.local in dev, or the environment). The embedding model stays local.
 */

const API = 'https://api.mistral.ai/v1'
export const CHAT_MODEL_DEFAULT = 'mistral-large-latest'
export const TRANSCRIBE_MODEL_DEFAULT = 'voxtral-small-transcribe-3'
/** Mistral Large 4 reads a million tokens; notes split a meeting only past this, which keeps a call's cost bounded */
export const MISTRAL_CONTEXT = 128_000

/** KEY=value lines (comments and blanks skipped, quotes taken off); a variable already set is left alone */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 1) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
    out[key] = value
  }
  return out
}

/** reads .env.local (then .env) from these folders into process.env, without overwriting what is already set */
export function loadEnvFiles(dirs: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const read: string[] = []
  for (const dir of dirs) for (const name of ['.env.local', '.env']) {
    const file = join(dir, name)
    if (!existsSync(file)) continue
    for (const [k, v] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) if (env[k] === undefined || env[k] === '') env[k] = v
    read.push(file)
  }
  return read
}

export const mistralKey = (env: NodeJS.ProcessEnv = process.env): string | undefined => env.MISTRAL_API_KEY?.trim() || undefined
export const mistralOn = (env: NodeJS.ProcessEnv = process.env): boolean => !!mistralKey(env)
const chatModel = () => process.env.MISTRAL_CHAT_MODEL?.trim() || CHAT_MODEL_DEFAULT
/**
 * Mistral Large 4 always thinks before it answers (low, medium or high; never none), and the thinking counts against
 * max_tokens: the answer's budget gets this much more on top, or a short budget comes back empty.
 */
export const THINKING_ROOM = 8192
const reasoningEffort = () => process.env.MISTRAL_REASONING_EFFORT?.trim() || 'low'
/** only the reasoning models take reasoning_effort; another one (MISTRAL_CHAT_MODEL) would refuse it */
const reasons = (model: string) => /^mistral-large-(4|latest)|^magistral/.test(model)
const transcribeModel = () => process.env.MISTRAL_TRANSCRIBE_MODEL?.trim() || TRANSCRIBE_MODEL_DEFAULT

/** a refused request, with Mistral's own message (never the key) */
export class MistralError extends Error {
  name = 'MistralError'
  constructor(public status: number, detail: string) { super(`Mistral answered ${status}: ${detail.slice(0, 300)}`) }
}

type Fetch = typeof fetch
/** 429 and 5xx are tried again after a pause (twice); anything else is the answer */
async function call(fetchFn: Fetch, url: string, init: RequestInit, signal?: AbortSignal, tries = 3): Promise<Response> {
  for (let i = 0; ; i++) {
    const res = await fetchFn(url, { ...init, signal })
    if (res.ok) return res
    const retry = (res.status === 429 || res.status >= 500) && i < tries - 1
    if (!retry) throw new MistralError(res.status, await res.text().catch(() => ''))
    await new Promise((r) => setTimeout(r, 1000 * 2 ** i))
    signal?.throwIfAborted()
  }
}

/** the text pieces of an SSE stream of chat completion chunks */
export async function* streamText(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') return
      const piece = JSON.parse(data)?.choices?.[0]?.delta?.content
      // a reasoning model can send a list of parts: only the text ones are the answer
      if (typeof piece === 'string') { if (piece) yield piece }
      else if (Array.isArray(piece)) for (const p of piece) if (p?.type === 'text' && p.text) yield p.text
    }
  }
}

/**
 * The notes engine on Mistral's chat API. Nothing to load or read ahead; the meaning search's embeddings still run on
 * the local engine (local), which this one hands embed and its lifecycle to.
 */
export class MistralEngine implements Engine {
  constructor(private local: Engine, private o: { key?: () => string | undefined; fetchFn?: Fetch } = {}) {}
  private key() {
    const k = (this.o.key ?? mistralKey)()
    if (!k) throw new Error('MISTRAL_API_KEY is not set')
    return k
  }
  async load(_modelPath: string, _contextSize: number, _minContext: number) { return { contextSize: MISTRAL_CONTEXT } }
  async unload() {}
  /** about four characters a token: close enough to split a long meeting into parts */
  async count(texts: string[]) { return texts.map((t) => Math.ceil(t.length / 4)) }
  async preload(_messages: EngineMessage[]) { return 0 }
  async chat(req: ChatRequest, onToken: (text: string) => void, signal?: AbortSignal): Promise<string> {
    const model = chatModel()
    const thinks = reasons(model)
    const body = {
      model,
      messages: req.messages,
      stream: true,
      ...(thinks ? { reasoning_effort: reasoningEffort() } : {}),
      ...(req.maxTokens ? { max_tokens: req.maxTokens + (thinks ? THINKING_ROOM : 0) } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    }
    const res = await call(this.o.fetchFn ?? fetch, `${API}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.key()}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
    }, signal)
    if (!res.body) throw new MistralError(res.status, 'empty answer')
    let all = ''
    for await (const piece of streamText(res.body)) {
      if (signal?.aborted) break
      all += piece
      onToken(piece)
    }
    return all
  }
  embed(modelPath: string, texts: string[]) { return this.local.embed(modelPath, texts) }
  unloadEmbed() { return this.local.unloadEmbed() }
  onExit(cb: () => void) { this.local.onExit(cb) }
  dispose() { this.local.dispose() }
}

/** names, companies, the title's words and the person's jargon: what Voxtral should spell as given */
export function contextBias(w: MeetingWords | undefined): string[] {
  if (!w) return []
  const terms = [...w.names, ...w.companies, ...(w.jargon ?? [])].map((x) => x.trim()).filter(Boolean)
  return [...new Set(terms)].slice(0, 50)
}

type VoxtralSegment = { text: string; start: number; end: number }
type VoxtralAnswer = { text?: string; language?: string | null; segments?: VoxtralSegment[] }

/**
 * Transcription on Voxtral: each chunk the pipeline cuts goes to /audio/transcriptions, its segments come back on
 * meeting time. A partial (the quick live reading) is skipped: Apple's speech shows the live words on a Mac, and every
 * call costs. language: undefined lets Voxtral hear which one it is.
 */
export function createMistralTranscriber(o: {
  key?: () => string | undefined
  language?: () => string | undefined
  words?: () => MeetingWords | undefined
  prompt?: () => string
  onLanguage?: (track: Chunk['track'], language: string, chars: number) => void
  signal?: AbortSignal
  fetchFn?: Fetch
}): Transcribe {
  return async (c, opt) => {
    if (opt?.partial) return []
    const key = (o.key ?? mistralKey)()
    if (!key) throw new Error('MISTRAL_API_KEY is not set')
    const form = new FormData()
    form.set('model', transcribeModel())
    form.set('file', new Blob([new Uint8Array(wavBytes(c.samples))], { type: 'audio/wav' }), 'chunk.wav')
    form.append('timestamp_granularities', 'segment')
    const language = o.language?.()
    if (language) form.set('language', language)
    for (const term of contextBias(o.words?.())) form.append('context_bias', term)
    const timeout = AbortSignal.timeout(Math.max(30_000, Math.round((c.samples.length / 16) * 4)))
    const res = await call(o.fetchFn ?? fetch, `${API}/audio/transcriptions`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form,
    }, o.signal ? AbortSignal.any([o.signal, timeout]) : timeout)
    const body = (await res.json()) as VoxtralAnswer
    const prompt = o.prompt?.() ?? ''
    const segments = body.segments?.length ? body.segments : body.text?.trim() ? [{ text: body.text, start: 0, end: c.samples.length / 16000 }] : []
    const lines: Line[] = []
    for (const s of segments) {
      const text = s.text.replace(/\s+/g, ' ').trim()
      if (!text || isSubtitleCredit(text) || (prompt && isPromptEcho(text, prompt))) continue
      lines.push({ track: c.track, startMs: Math.round(c.startMs + s.start * 1000), endMs: Math.round(c.startMs + s.end * 1000), text })
    }
    const heard = body.language ?? language
    if (heard && lines.length) o.onLanguage?.(c.track, heard, lines.reduce((n, l) => n + l.text.length, 0))
    return lines
  }
}
