import {previousSpeaker} from '../../shared/transcriptReplacement'
import { AUDIO_SPEAKER } from '../../shared/audioUpload'
import { onCaptureStart, recordingFinished, recordingPaused, type TranscribeWarn, type Track } from '../capture'
import { onMeetingStart, onMeetingStop } from '../meeting'
import { isFake } from '../paths'
import { feedRecording } from './backfill'
import type { Meeting, Segment, Store } from '../store'
import { createPipeline, type Pipeline } from './pipeline'
import { createCleanMic, type CleanMic } from './cleanMic'
import { loadAec3 } from './aec3'
import { echoConfidence } from './echo'
import { appleSpeechAvailable, installSpeechLocale, readSpeechLocales, speechDisagrees, speechFits, wantedSpeechLocale, type SpeechHost, type SpeechLocales } from './appleSpeech'
import { whisperLanguage, type Spoken } from '../../shared/spoken'
import { basename } from 'node:path'
import { createWhisperServer, recoverer, vadModelPath, whisperServerPath, type WhisperServer } from './server'
import { clipStart, hearsClip } from './speedCheck'
import { createTranscriber, type Line, type Transcribe } from './transcribe'
import { meetingWords, respell, whisperPrompt } from '../vocab'
import { createMistralTranscriber, mistralOn } from '../mistral'
import type { TranscriptPartial } from '../../shared/types'
import type { Chunk } from './chunker'
import { MicInput } from './micInput'

/**
 * Live transcription of the meeting being recorded: the capture's audio goes through a pipeline (chunks, whisper-server,
 * echo check) that saves lines to the store and tells the window. A meeting's session is found by its id, whichever of
 * "meeting started" and "capture started" comes first, so the order the hooks were registered in does not matter.
 */
type Session = { complete?: () => boolean; pipeline: Pipeline | null; priorLines: Set<number>; done?: Promise<void>; store?: SessionStore; refresh?: (id: string) => void
  /** a saved recording that could not be read to the end (transcribeRecorded): the meeting keeps waiting */
  failed?: boolean
  /** a live meeting whose speech engine was there: a transcript left incomplete is queued for its saved recording */
  liveEngine?: boolean
  replacement?: boolean
  /** the mic without echo, for listening back (cleanMic.ts) */
  cleanMic?: CleanMic
  aborted?: () => boolean
  /** Apple's speech listens in this locale for the meeting (null: whisper only); off once whisper hears another language */
  speech?: string | null
  micQuickAfterFinal?: boolean
  /** Live input only: saved-file transcription must never influence call detection. */
  live?: { quietSince: number; mic: MicInput; micFrom?: number; frames: Partial<Record<Track, number>> } }

/**
 * The saved transcript comes from whisper; Apple's words are the live view. Languages listed here are the ones where Apple's
 * finals measured as good or better on real meeting audio, and are saved instead, skipping whisper.
 * None yet: the ruling waits for the measurements.
 */
export const APPLE_FINALS_LANGUAGES: ReadonlySet<string> = new Set<string>()

/** seconds of someone talking with no word from Apple's speech before whisper's own readings take over (its first words can take a while to warm up) */
const SPEECH_WATCH_POLLS = 15
/** Switching live readers clears its words, so give the pre-mute final the first turn. */
function micQuickReads(s: Session, on: boolean) {
  const words = s.pipeline?.partials().find(part => part.track === 'me')?.words ?? []
  if (words.some(word => word.muteMs !== undefined)) { s.micQuickAfterFinal = on; return }
  delete s.micQuickAfterFinal
  s.pipeline?.setQuickReads(on, 'me')
}

/** Apple's speech is set aside for the rest of this meeting: whisper's quick readings come back */
function speechOff(s: Session, why: string) {
  if (!s.speech) return
  console.log(`speech: ${why}: Apple's words are set aside for this meeting`)
  s.speech = null
  s.pipeline?.setQuickReads(true, 'them')
  micQuickReads(s, true)
}

/** what the Mac's speech can do, read once at start-up (nothing where it is not available) */
let speechLocales: SpeechLocales = { available: false, supported: [], installed: [] }
let speechDeps: { ui: () => string; last: () => string | null; install: (locale: string) => Promise<boolean> } | undefined
/** the spoken language picked (English only or Multi-language), read each time it matters */
let spokenNow: () => Spoken = () => 'en'
const installing = new Set<string>()
/**
 * The locale Apple's speech listens in for a new meeting, or null for whisper only. A wanted locale whose model is not on the
 * Mac yet is fetched now (once, in the background) for the next meeting.
 */
const decided = new Map<string, string | null>()
export function speechLocaleFor(meetingId?: string): string | null {
  // one decision per meeting, whichever of the recorder and the transcription asks first
  if (meetingId && decided.has(meetingId)) return decided.get(meetingId)!
  const out = decide()
  if (meetingId) { decided.set(meetingId, out); if (decided.size > 50) decided.delete(decided.keys().next().value!) }
  return out
}
function decide(): string | null {
  if (!speechDeps || !speechLocales.available) return null
  const wanted = wantedSpeechLocale({ spoken: spokenNow(), supported: speechLocales.supported, last: speechDeps.last(), ui: speechDeps.ui() })
  if (!wanted) return null
  if (speechLocales.installed.includes(wanted)) return wanted
  if (!installing.has(wanted)) {
    installing.add(wanted)
    console.log(`speech: fetching Apple's ${wanted} model for the next meeting`)
    void speechDeps.install(wanted).then((ok) => { if (ok) speechLocales = { ...speechLocales, installed: [...speechLocales.installed, wanted] } }).finally(() => installing.delete(wanted))
  }
  return null
}
/**
 * The spoken language was changed (the note's footer or Settings): whisper hears it from the next chunk on. A recording
 * switched to English only whose Apple speech listens in another language gets whisper's quick readings back instead.
 */
export function spokenChanged() {
  const spoken = spokenNow()
  for (const s of sessions.values()) if (s.speech && !speechFits(spoken, s.speech)) speechOff(s, 'English only was picked')
}
/** segments and hideSegments: the echo sweep after the meeting (tests may leave them out) */
type SessionStore = Pick<Store, 'updateMeeting'> & Partial<Pick<Store, 'segments' | 'hideSegments' | 'meeting' | 'deleteSegments'>>

let server: WhisperServer | undefined
let serverKey: string | undefined
const sessions = new Map<string, Session>()
/** Unknown, stale or paused input is not evidence that a conversation ended. */
export function liveSilentMs(id: string, now = Date.now()): number {
  const s = sessions.get(id), live = s?.live
  if (!s?.pipeline || !live || recordingPaused(id)) return 0
  const tracks: Track[] = live.micFrom === Infinity ? ['them'] : ['me', 'them']
  if (tracks.some(track => now - (live.frames[track] ?? -Infinity) > 3000)) return 0
  return Math.max(0, now - live.quietSince)
}

/** language: a code whisper is told for every chunk instead of the spoken setting (a phone recording's own) */
export type RecordedOptions = { signal?: AbortSignal; progress?: (ms: number) => void; fromMs?: Partial<Record<Track,number>>; save?: (segments: Omit<Segment,'id'>[]) => void; language?: string }
type Recorded = (id: string, tracks: Partial<Record<Track, AsyncIterable<Float32Array>>>, stopped?: () => boolean, options?: RecordedOptions) => Promise<boolean>
let recorded: Recorded = async () => false
/**
 * A meeting recorded before the speech model was in (#30): its saved tracks (16 kHz) go through the same pipeline as a
 * live meeting. true: all of it is transcribed (the meeting no longer waits); false: no model yet, already being
 * transcribed, or the recording couldn't be read to the end (it waits for the next try).
 */
export const transcribeRecorded: Recorded = (id, tracks, stopped, options) => recorded(id, tracks, stopped, options)
/** how much was heard in each language, per meeting; kept after the transcript is done, for the notes */
const heard = new Map<string, Map<string, number>>()

/** The language most of the meeting was said in (whisper's name for it, e.g. "spanish"); null when not known */
export function meetingLanguage(id: string): string | null {
  let best: string | null = null, most = 0
  for (const [lang, n] of heard.get(id) ?? []) if (n > most) { best = lang; most = n }
  return best
}

/** How long whisper-server stays up after the last meeting's transcript is done: back-to-back meetings skip the load */
export const SERVER_IDLE_MS = 10 * 60_000
let idleTimer: NodeJS.Timeout | undefined
let idleMs = SERVER_IDLE_MS

/** a live meeting's transcript came out incomplete and its saved recording is queued (savedTranscription picks it up) */
let queuedListener: ((id: string) => void) | undefined

/** whisper-server left the graphics card during a meeting (Windows and Linux) */
let gpuOffListener: (() => void) | undefined
export function onWhisperGpuOff(cb: () => void) { gpuOffListener = cb }

/** One whisper-server while meetings need it: started (warmed up) when one starts, let go a while after the last */
/** keepCpu: the speed check found the processor faster than the graphics here: whisper never tries the graphics */
function serverFor(model: string, pidFile: string | undefined, make?: (model: string, pidFile?: string) => WhisperServer, o: { cpuOnly?: boolean; keepCpu?: boolean } = {}): WhisperServer {
  clearTimeout(idleTimer)
  const key = `${model}|${pidFile}`
  if (!server || serverKey !== key) {
    void server?.stop()
    server = make ? make(model, pidFile) : createWhisperServer({ binary: whisperServerPath(), model, pidFile, vadModel: vadModelPath(), gpuFallback: process.platform !== 'darwin' && !o.keepCpu, cpuOnly: o.cpuOnly || o.keepCpu, onGpuOff: () => gpuOffListener?.(), checkGpu: async (url) => { const clip = clipStart(); return !clip || hearsClip(url, clip) } })
    serverKey = key
  }
  return server
}

/** no meeting left to transcribe: whisper-server's memory goes back to the Mac after a while */
function armServerIdle() {
  clearTimeout(idleTimer)
  if (sessions.size || !server) return
  idleTimer = setTimeout(() => {
    if (sessions.size || !server) return
    const s = server
    server = undefined; serverKey = undefined
    void s.stop().catch((e) => console.error('stopping whisper-server failed', e))
  }, idleMs)
}

/** The note about "no speech model" waits a moment so the widget, which opens on the same meeting start, is there to show it */
const NO_MODEL_NOTE_DELAY_MS = 400

export function hookTranscription(p: {
  store: Pick<Store, 'addSegments' | 'updateMeeting'> & Partial<Pick<Store, 'segments' | 'hideSegments' | 'meeting' | 'deleteSegments'>>
  /** the speech model, once setup has it */
  modelPath: () => string | undefined
  /** smaller speech models already on disk, best first: one takes over when the processor is too slow for the model (#156) */
  smallerModels?: () => string[]
  send: (seg: Omit<Segment, 'id'>) => void
  /** saved echoes changed during recording or the final sweep: the window reads them again */
  refresh?: (meetingId: string) => void
  /** a quick reading of what is being said right now; none: no partials */
  sendPartial?: (part: TranscriptPartial) => void
  /** for tests: how long a me line waits for the echo check, and the extra wait while their line is on its way */
  holdMs?: number
  extraWaitMs?: number
  /** trouble to show the person (once per meeting each) */
  warn: (code: TranscribeWarn) => void
  /** where whisper-server keeps its pid, so a later start can clean up after a crash */
  pidFile?: string
  /** for tests; heard(language, chars, locked) says what language a chunk was in */
  transcriber?: ((c: Chunk, heard?: (language: string, chars: number, locked?: boolean) => void, o?: { partial?: boolean }) => Promise<Line[]> | Line[]) | undefined
  onStart?: (fn: (m: Meeting) => void) => unknown
  onStop?: (fn: (m: Meeting) => void) => unknown
  /** for tests: a stand-in whisper-server, and how long it stays up after the last meeting */
  server?: (model: string, pidFile?: string) => WhisperServer
  serverIdleMs?: number
  /** who said a line of the other side, as the call app showed it (callNames); null: Them */
  nameOf?: (meetingId: string, startMs: number, endMs: number) => string | null
  /** Apple's on-device speech for the live words (macOS 26, Apple Silicon): where to ask what it can do, and the locale choices */
  speech?: { host: SpeechHost; binary: string; ui: () => string; last: () => string | null; locales?: () => Promise<SpeechLocales>; install?: (locale: string) => Promise<boolean> }
  /** the spoken language picked in Settings or the note (English only when left out) */
  spoken?: () => Spoken
  /** a live transcript came out incomplete (whisper-server died, #127): its saved recording waits to be transcribed */
  queued?: (meetingId: string) => void
  /** Windows and Linux, from the speed check: whisper on the processor alone (faster there than the built-in graphics) */
  cpuOnly?: () => boolean
  /** Windows and Linux, from the speed check: no speech model keeps up live, so meetings are transcribed after they end */
  afterMeeting?: () => boolean
  /** the meeting's folder, where the mic without echo is kept for listening back (#166); none: not kept */
  meetingDir?: (meetingId: string) => string
}): () => void {
  idleMs = p.serverIdleMs ?? SERVER_IDLE_MS
  // the echo canceller is ready long before the first meeting: the mic's copy of their voice goes before whisper reads it
  void loadAec3()
  queuedListener = p.queued
  spokenNow = p.spoken ?? (() => 'en')
  if (p.speech && appleSpeechAvailable(p.speech.host)) {
    const sp = p.speech
    speechDeps = { ui: sp.ui, last: sp.last, install: sp.install ?? ((l) => installSpeechLocale(sp.binary, l)) }
    void (sp.locales ?? (() => readSpeechLocales(sp.binary)))().then((l) => { speechLocales = l; if (l.available) console.log(`speech: Apple's on-device speech can listen in ${l.installed.length} of ${l.supported.length} locales`) })
  } else { speechDeps = undefined; speechLocales = { available: false, supported: [], installed: [] } }
  /** later: the saved recording of a meeting that was waiting for the speech model (transcribeRecorded) */
  const open = (id: string, later = false, options?: RecordedOptions): Session => {
    const have = sessions.get(id)
    if (have) return have
    // A later live session cannot finish audio awaiting deferred transcription; the recording itself can.
    const priorSegments=later?p.store.segments?.(id)??[]:[]
    const pendingBefore = later ? false : p.store.meeting?.(id)?.transcriptionPending
    p.store.updateMeeting(id, { transcriptionPending: true })
    let saveFailed = false
    const warned = new Set<TranscribeWarn>()
    const warnOnce = (k: TranscribeWarn) => { if (!warned.has(k)) { warned.add(k); p.warn(k) } }
    let transcribe: Transcribe | undefined
    const langs = new Map<string, number>()
    heard.set(id, langs)
    const hear = (lang: string, chars: number, locked = false) => {
      langs.set(lang, (langs.get(lang) ?? 0) + chars)
      // whisper, sure of the language (locked on it), hears another one than Apple listens in: back to whisper's own quick readings
      if (locked && s.speech && speechDisagrees(s.speech, lang)) speechOff(s, `whisper heard ${lang}, not ${s.speech}`)
    }
    const promptOf = () => { const m = p.store.meeting?.(id); return m ? whisperPrompt(meetingWords(m)) : '' }
    if (p.transcriber) { const f = p.transcriber; transcribe = async (c, o) => f(c, (l, n, locked) => hear(l, n, locked), o) }
    // fake mode's stand-in is loaded only in fake mode, so it stays out of what real runs load
    else if (isFake()) transcribe = async (c, o) => (await import('./fake')).fakeTranscribe(c, o, promptOf(), whisperLanguage(spokenNow()))
    // a Mistral key: Voxtral reads every chunk, no whisper-server and no speech model needed on disk
    else if (mistralOn()) {
      const wordsOf = () => { const m = p.store.meeting?.(id); return m ? meetingWords(m) : undefined }
      transcribe = createMistralTranscriber({ language: () => options?.language ?? whisperLanguage(spokenNow()), words: wordsOf, prompt: promptOf,
        onLanguage: (_t, lang, chars) => hear(lang, chars), signal: options?.signal })
    }
    else {
      const model = p.modelPath()
      if (model) {
        const keepCpu = !!p.cpuOnly?.()
        let srv = serverFor(model, p.pidFile, p.server, { keepCpu })
        srv.resetBudget()
        // no other meeting on it: a graphics card set aside earlier gets another chance (#156: it stayed off until a restart)
        if (!sessions.size) srv.gpuAgain(later ? 'a saved recording' : 'a new meeting')
        // the model takes a few seconds to load: start now, so the first chunk does not wait for it (not for a meeting read after it ends)
        if (later || !p.afterMeeting?.()) srv.url().catch((e) => console.error('whisper-server did not start', e))
        const pauseLive = (why: string) => {
          if (s.pipeline?.paused()) return
          console.warn(`ASR ${why}: live transcription pauses, and the saved recording finishes the transcript after the meeting`)
          s.pipeline?.pause()
          warnOnce('live-paused')
        }
        const tried = new Set([model])
        let reading = model
        let judged: WhisperServer | undefined
        /**
         * On the processor and slower than the audio (#156): a smaller model already on disk takes over, or live
         * transcription pauses. A saved recording has no hurry: it just takes longer.
         */
        const tooSlow = () => {
          if (later || judged === srv || !srv.tooSlow) return
          judged = srv
          const why = `whisper-server on the processor reads ${basename(reading)} at ${srv.cpuRtf ? `${srv.cpuRtf.toFixed(2)} x` : 'more than'} the audio's length`
          const next = (p.smallerModels?.() ?? []).find((m) => !tried.has(m))
          // only when no other meeting shares the server
          if (next && [...sessions.values()].every((x) => x === s)) {
            tried.add(next); reading = next
            console.warn(`ASR ${why}: ${basename(next)} takes over for the rest of this meeting`)
            srv = serverFor(next, p.pidFile, p.server, { cpuOnly: true, keepCpu })
            srv.resetBudget()
            srv.url().catch((e) => console.error('whisper-server did not start', e))
            return
          }
          pauseLive(why)
        }
        // relaunches spent: nothing more goes to whisper this meeting
        const gaveUp = () => { if (!later) pauseLive('whisper-server will not be started again this meeting') }
        transcribe = createTranscriber({ url: () => srv.url(), recover: (reason, used) => recoverer(srv, { slow: tooSlow, gaveUp })(reason, used),
          // a saved recording has no hurry: on the processor a request may take 10 times its audio
          timeoutMs: (n) => (later && srv.cpuOnly ? Math.max(srv.timeoutMs(n), Math.round((n / 16) * 10)) : srv.timeoutMs(n)),
          onTimed: (n, ms, used) => { srv.timed(n, ms, used); tooSlow() },
          onLanguage: (_t, lang, chars, locked) => hear(lang, chars, locked), prompt: promptOf,
          language: () => options?.language ?? whisperLanguage(spokenNow()), signal: options?.signal })
      } else {
        console.warn('no speech model yet: this meeting is recorded but not transcribed')
        setTimeout(() => warnOnce('no-speech-model'), NO_MODEL_NOTE_DELAY_MS)
      }
    }
    if (transcribe && !later) {
      const read = transcribe
      transcribe = async (chunk, opts) => {
        if (chunk.track !== 'me' || !s.live) return read(chunk, opts)
        const lines: Line[] = []
        for (const clip of s.live.mic.audible(chunk)) {
          if (opts?.partial && clip.startMs < (s.live.micFrom ?? 0)) continue
          const result = await read(clip, opts)
          if (!opts?.partial || clip.startMs >= (s.live.micFrom ?? 0)) lines.push(...result)
        }
        return lines
      }
    }
    if (transcribe && options) {
      const read = transcribe
      transcribe = async (chunk, opts) => {
        if (options.signal?.aborted) return []
        try {
          const lines = await read(chunk, opts)
          if (options.signal?.aborted) return []
          options.progress?.(chunk.startMs + chunk.samples.length / 16)
          return lines
        } catch (error) { if (options.signal?.aborted) return []; throw error }
      }
    }
    // a reading of part of a saved recording (from a gap) would make a copy with holes: the one there stays
    const whole = !later || !Object.values(options?.fromMs ?? {}).some((ms) => (ms ?? 0) > 0)
    const cleanMic = transcribe && whole && p.meetingDir ? createCleanMic(p.meetingDir(id)) : undefined
    const s: Session = {
      cleanMic, aborted: () => !!options?.signal?.aborted,
      complete: () => !!transcribe && !pendingBefore && !saveFailed && !warned.has('transcribe-failed') && !s.failed && !options?.signal?.aborted && !s.pipeline?.paused() && !Object.keys(s.pipeline?.gaps() ?? {}).length,
      replacement: !!options?.save, liveEngine: !later && !!transcribe, store: p.store, refresh: p.refresh, speech: speechLocaleFor(id), priorLines: new Set(p.store.segments?.(id).map((s) => s.id) ?? []),
      pipeline: transcribe ? createPipeline({ meetingId: id, transcribe, save: (segs) => {
        try { if(options?.save) options.save(segs); else p.store.addSegments(segs) } catch (e) { saveFailed = true; throw e }
        if (segs.some(s => s.hidden)) p.refresh?.(id)
      }, emit: options?.save ? () => {} : seg => {
        if (s.live && seg.text.trim()) s.live.quietSince = Date.now()
        p.send(seg)
      }, emitPartial: options?.save || !p.sendPartial ? undefined : part => {
        if (s.live && part.text.trim()) s.live.quietSince = Date.now()
        p.sendPartial?.(part)
        if (part.track === 'me' && s.micQuickAfterFinal !== undefined && !part.words?.length) micQuickReads(s, s.micQuickAfterFinal)
      }, holdMs: p.holdMs, extraWaitMs: p.extraWaitMs, onWarn: warnOnce,
        nameOf: (a, b) => p.store.meeting?.(id)?.source === 'audio-file' ? AUDIO_SPEAKER : p.nameOf?.(id, a, b) ?? previousSpeaker(priorSegments,'them',a,b),
        respell: (t) => { const m = p.store.meeting?.(id); return m ? respell(t, meetingWords(m)) : t },
        cleanMic: cleanMic && ((ms, x) => cleanMic.push(ms, x)) }) : null,
    }
    if (s.speech) s.pipeline?.setQuickReads(false)
    // the speed check found no speech model that keeps up live here: the meeting is recorded, and the saved recording
    // gives the transcript once it ends (never a refusal to record)
    if (!later && s.pipeline && p.afterMeeting?.()) {
      console.info('ASR this computer transcribes meetings after they end: live transcription is off')
      s.pipeline.pause()
      setTimeout(() => warnOnce('live-paused'), NO_MODEL_NOTE_DELAY_MS)
    }
    sessions.set(id, s)
    return s
  }

  const offStart = (p.onStart ?? onMeetingStart)((m) => { open(m.id) })
  recorded = async (id, tracks, stopped, options) => {
    if (sessions.has(id) || !p.modelPath()) return false
    const s = open(id, true, options)
    if (!s.pipeline) { sessions.delete(id); return false }
    const pipe = s.pipeline
    // no live view to keep up with: only the saved lines
    pipe.setQuickReads(false)
    let ms = 0
    try { ms = await feedRecording({ tracks, fromMs: options?.fromMs, push: (t, at, x) => pipe.push(t, at, x), backlogMs: () => pipe.backlogMs(), stopped: () => !!stopped?.() || !!options?.signal?.aborted }) } catch (e) { s.failed = true; console.error('reading a saved recording failed', id, e) }
    if (stopped?.() || options?.signal?.aborted) s.failed = true
    await finishSession(id, s, undefined, p.store)
    console.log(`ASR transcribed ${Math.round(ms / 1000)} s of a saved recording${s.failed ? ', not all of it' : ''}`)
    return !!s.complete?.()
  }
  // each capture of a meeting (a restarted recorder is a new one) feeds that meeting's session
  const offCapture = onCaptureStart((c, meetingId) => {
    const s = open(meetingId)
    const live: NonNullable<Session['live']> = { quietSince: Date.now(), mic: s.live?.mic ?? new MicInput(), micFrom: s.live?.micFrom, frames: {} }
    s.live = live
    const silence = (ms: number, samples: Float32Array) => s.pipeline?.push('me', ms, samples)
    c.on('level', () => { if (s.live === live) live.mic.tick(silence) })
    let appleMic = !!s.speech, appleCall = !!s.speech
    c.on('mic-boundary', ({ muted, ms }) => {
      if (s.live !== live) return
      live.micFrom = muted ? Infinity : ms
      live.quietSince = Date.now()
      live.mic.boundary(muted, ms, silence)
      if (muted) {
        const part = s.pipeline?.partials().find(part => part.track === 'me')
        if (part?.words?.length) {
          for (const word of part.words) word.muteMs ??= ms
          try { p.sendPartial?.(part) } catch (error) { console.error('sending held mic words failed', error) }
        }
      }
    })
    c.on('pcm', (track, ms, samples) => {
      if (s.live !== live || !samples.length || (track === 'me' && ms < (live.micFrom ?? 0))) return
      s.pipeline?.push(track, ms, samples)
      const now = Date.now()
      // A gap, restart or pause must earn a new quiet minute, not count missing audio as silence.
      if (now - (live.frames[track] ?? -Infinity) > 3000 || recordingPaused(meetingId) || s.pipeline?.talking('me') || s.pipeline?.talking('them')) live.quietSince = now
      live.frames[track] = now
    })
    // Apple's speech that never speaks up: the helper says so, or someone has talked for a while with no word from it
    c.on('speech-off', () => { if (s.live === live) speechOff(s, 'the helper could not run it') })
    // Apple listening on one track only: whisper's own quick readings cover the other
    c.on('speech-ready', (tracks) => {
      if (s.live !== live || !s.speech || !s.pipeline) return
      const heardMic = tracks.includes('me')
      if (heardMic !== appleMic) micQuickReads(s, !heardMic)
      appleMic = heardMic
      const heardCall = tracks.includes('them')
      if (heardCall !== appleCall) s.pipeline.setQuickReads(!heardCall, 'them')
      appleCall = heardCall
    })
    let heardSpeech = false, talkedPolls = 0
    const watch = setInterval(() => {
      if (!s.speech || heardSpeech || !s.pipeline) { clearInterval(watch); return }
      if (s.pipeline.talking('me') || s.pipeline.talking('them')) talkedPolls++
      if (talkedPolls >= SPEECH_WATCH_POLLS) { clearInterval(watch); speechOff(s, 'no words came while people talked') }
    }, 1000)
    c.on('ended', () => { clearInterval(watch); live.frames = {} })
    // Apple's words: the live view (whisper's line replaces them), or the saved line too where Apple measured as good
    c.on('speech', (f) => {
      if (s.live !== live || (f.track === 'me' && f.startMs < (live.micFrom ?? 0))) return
      heardSpeech = true
      if (s.live && f.text.trim()) s.live.quietSince = Date.now()
      if (!s.speech || !s.pipeline) return
      const saves = APPLE_FINALS_LANGUAGES.has(s.speech.split('-')[0])
      if (f.final && saves) s.pipeline.speechLines(f.track, [{ track: f.track, startMs: Math.round(f.startMs), endMs: Math.round(f.endMs), text: f.text }])
      else s.pipeline.speechPartial(f.track, { final: f.final, startMs: Math.round(f.startMs), endMs: Math.round(f.endMs), text: f.text, ...(f.words ? { words: f.words } : {}) })
    })
  })
  const offStop = (p.onStop ?? onMeetingStop)((m) => {
    const s = sessions.get(m.id)
    if (s) finishSession(m.id, s, () => recordingFinished(m.id), p.store)
  })
  return () => {
    for (const off of [offStart, offCapture, offStop]) if (typeof off === 'function') off()
  }
}

/**
 * Every line is in: me lines that are the mic's copy of what the other side said are hidden (kept, out of the transcript,
 * to be shown again). Live, a me line is only checked against their lines that had arrived in time; without headphones
 * some echoes slip through that. Only a meeting where echo was heard in the audio: with headphones every me line is the person's own.
 */
function sweepEcho(id: string, s: Session) {
  const store = s.store
  if (!store?.segments || !store.hideSegments || !s.pipeline?.echoPresent()) return
  try {
    const pipe = s.pipeline
    // A resumed session may overlap the previous final line; its audio cannot reclassify saved words.
    const lines = store.segments(id).filter(line => !s.priorLines.has(line.id)), them = lines.filter(line => line.track === 'them')
    const matches = lines.filter(line => line.track === 'me').map(line => ({ id: line.id, confidence: echoConfidence(line, them, { echo: true, correlatedAt: ms => pipe.echoAt(ms), over: (a, b) => pipe.echoOver(a, b), offsetMs: pipe.echoOffset() }) }))
    const gone = matches.filter(line => line.confidence).map(line => line.id)
    if (!gone.length) return
    store.hideSegments(gone, matches.filter(line => line.confidence === 'high').map(line => line.id))
    console.log(`echo: ${gone.length} me line(s) hidden after the meeting`)
    s.refresh?.(id)
  } catch (e) { console.error('hiding echoes failed', e) }
}

/**
 * A track with audio that got no lines live (a failed or dropped chunk, or paused): its lines from there on go, and the
 * saved recording reads the track again from that point (it starts where a track's lines end), so the transcript never
 * has a hole in it (#156).
 */
function clearAfterGaps(id: string, s: Session) {
  const gaps = s.pipeline?.gaps() ?? {}
  const store = s.store
  if (!store?.segments || !store.deleteSegments || !Object.keys(gaps).length) return
  try {
    const ids = store.segments(id, { hidden: true }).filter((l) => !s.priorLines.has(l.id) && l.startMs >= (gaps[l.track] ?? Infinity)).map((l) => l.id)
    if (!ids.length) return
    store.deleteSegments(ids)
    console.warn(`ASR ${ids.length} line(s) after audio that got none are read again from the saved recording`)
    s.refresh?.(id)
  } catch (e) { console.error('clearing lines after a gap failed', e) }
}

/** After the recorder is done (no more audio coming), the pipeline finishes what it has, then echoes are swept */
function finishSession(id: string, s: Session, audioDone: () => Promise<void> = () => Promise.resolve(), store?: SessionStore): Promise<void> {
  s.store ??= store
  let queued = false
  s.done ??= audioDone().then(() => s.pipeline?.finish()).then(() => {
    if (s.cleanMic && s.pipeline) s.cleanMic.finish({ echo: s.pipeline.echoPresent(), ...s.pipeline.span(), failed: !!s.failed || !!s.aborted?.() })
    if (!s.replacement) clearAfterGaps(id, s)
    if (!s.replacement) sweepEcho(id, s)
    if (!s.replacement && s.complete?.()) s.store?.updateMeeting(id, { transcriptionPending: false })
    // whisper-server went down partway (#127): the audio is all in the saved recording, so the rest is transcribed from
    // there, from where the lines end. Queued (not left as is) because a meeting with some lines is otherwise never picked up.
    else if (s.liveEngine) { s.store?.updateMeeting(id, { transcriptionState: 'queued' }); queued = true; console.warn('ASR the transcript is incomplete: the rest is transcribed from the saved recording') }
  }).catch((e) => { s.failed = true; console.error('finishing the transcript failed', e) }).finally(() => {
    // the meeting's main language is kept with it, for notes written later (after a restart too)
    const lang = meetingLanguage(id)
    if (lang) { try { s.store?.updateMeeting(id, { language: lang }) } catch (e) { console.error('saving the language failed', e) } }
    heard.delete(id)
    if (sessions.get(id) === s) sessions.delete(id)
    armServerIdle()
    if (queued) { try { queuedListener?.(id) } catch (e) { console.error('queueing the saved recording failed', e) } }
  })
  return s.done
}

/** The meeting's live transcript is still being worked on or finished: its saved recording must wait */
export const transcriptOpen = (id: string): boolean => sessions.has(id)

/** Resolves when the meeting's transcript is all saved (after it stops); at once when there is nothing left to do */
export const transcriptFinished = (id: string): Promise<void> => sessions.get(id)?.done ?? Promise.resolve()

export const transcriptPartials = (): TranscriptPartial[] => [...sessions.values()].flatMap((s) => s.pipeline?.partials() ?? [])

/** The most audio waiting for transcription on any track of any meeting, in ms: model work makes way past 30 s */
export const transcriptionBacklogMs = (): number => Math.max(0, ...[...sessions.values()].map((s) => s.pipeline?.backlogMs() ?? 0))

/** Lines are still being worked on or held */
export const transcribing = (): boolean => sessions.size > 0

/** Quitting: finish the transcript of any meeting (the recorder has been stopped first); after capMs give up */
export async function settleTranscription(capMs = 20_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const cap = new Promise<void>((r) => { timer = setTimeout(r, capMs) })
  await Promise.race([Promise.all([...sessions].map(([id, s]) => finishSession(id, s))), cap])
  clearTimeout(timer)
}

/** Quitting: whisper-server goes with the app */
/**
 * A Mac with little memory: whisper-server goes now, not ten minutes after the last meeting, so the notes model does not
 * load next to it (a 24 GB Mac froze with both loaded). Never while a meeting or a saved recording is being transcribed.
 */
export async function releaseIdleSpeech(): Promise<void> {
  if (sessions.size || !server) return
  clearTimeout(idleTimer)
  const s = server
  server = undefined; serverKey = undefined
  await s.stop().catch((e) => console.error('stopping whisper-server failed', e))
}

export function stopTranscriptionServer() { clearTimeout(idleTimer); server?.kill(); server = undefined; serverKey = undefined }
