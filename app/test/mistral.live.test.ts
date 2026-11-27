import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createMistralTranscriber, loadEnvFiles, MistralEngine } from '../src/main/mistral'
import { FakeEngine } from '../src/main/notes/fake'

/**
 * Calls the real Mistral API with the key in app/.env.local (a few cents at most). Off unless MISTRAL_LIVE=1:
 *   MISTRAL_LIVE=1 pnpm exec vitest run test/mistral.live.test.ts
 * The audio is spoken by macOS's `say`, so this runs on a Mac only.
 */
const live = process.env.MISTRAL_LIVE === '1'
if (live) loadEnvFiles([join(__dirname, '..')])

/** 16 kHz mono floats from a WAV file macOS made (afconvert writes a plain 44-byte header here) */
function samplesOf(wav: Buffer): Float32Array {
  const data = wav.indexOf('data') + 8
  const n = (wav.length - data) / 2
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = wav.readInt16LE(data + i * 2) / 32768
  return out
}

describe.skipIf(!live)('Mistral, live', () => {
  it('Voxtral transcribes French speech', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yogurt-live-'))
    execFileSync('say', ['-v', 'Thomas', '-o', join(dir, 'fr.aiff'), 'Bonjour Marc, Julie envoie le devis avant vendredi.'])
    execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', join(dir, 'fr.aiff'), join(dir, 'fr.wav')])
    const t = createMistralTranscriber({ words: () => ({ title: '', names: ['Julie', 'Marc'], companies: [] }) })
    const lines = await t({ track: 'them', startMs: 60_000, samples: samplesOf(readFileSync(join(dir, 'fr.wav'))) })
    const text = lines.map((l) => l.text).join(' ')
    console.log('Voxtral:', text)
    expect(text).toMatch(/Julie/)
    expect(text).toMatch(/devis/)
    expect(lines[0].startMs).toBeGreaterThanOrEqual(60_000)
  }, 60_000)

  it('Mistral Large streams notes in French', async () => {
    const engine = new MistralEngine(new FakeEngine())
    let pieces = 0
    const answer = await engine.chat({ messages: [{ role: 'user', content: 'Transcription : « Marc : on valide la feuille de route jeudi. Julie : j\'envoie le devis vendredi. » Donne les tâches, une par ligne, au format « Qui — quoi — quand ».' }], maxTokens: 200 }, () => pieces++)
    console.log('Mistral Large:', answer)
    expect(pieces).toBeGreaterThan(1)
    expect(answer).toMatch(/Julie/)
  }, 60_000)
})
