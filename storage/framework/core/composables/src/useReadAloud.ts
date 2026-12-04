import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'

export interface UseReadAloudOptions {
  /** Locale code such as `'en'`, `'de'`, `'nl'`, or full BCP-47 tag like `'de-DE'`. */
  locale?: string
  /** Speech rate (0.5..2.0, default 1.0). */
  rate?: number
  /** Speech pitch (0.5..2.0, default 1.0). */
  pitch?: number
  /** Maximum characters per utterance chunk to avoid browser long-utterance stalls. */
  chunkLength?: number
}

export interface UseReadAloudReturn {
  isSupported: Ref<boolean>
  isSpeaking: Ref<boolean>
  rate: Ref<number>
  speak: (text: string, overrides?: Partial<UseReadAloudOptions>) => boolean
  speakElement: (selector?: string, overrides?: Partial<UseReadAloudOptions>) => boolean
  stop: () => void
}

const BCP47_MAP: Record<string, string> = {
  de: 'de-DE',
  nl: 'nl-NL',
  en: 'en-US',
  fr: 'fr-FR',
  es: 'es-ES',
  it: 'it-IT',
}

function resolveLang(locale?: string): string {
  const raw = String(locale ?? 'en').trim()
  if (raw.includes('-'))
    return raw
  return BCP47_MAP[raw.slice(0, 2).toLowerCase()] ?? 'en-US'
}

function chunkSpeechText(text: string, maxLen = 220): string[] {
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean)
  const chunks: string[] = []
  let current = ''

  for (const sentence of sentences) {
    if ((current.length + sentence.length + 1) <= maxLen) {
      current = current ? `${current} ${sentence}` : sentence
    }
    else {
      if (current)
        chunks.push(current)
      current = sentence.length > maxLen ? sentence.slice(0, maxLen) : sentence
    }
  }
  if (current)
    chunks.push(current)
  return chunks
}

/**
 * Accessible "Read Aloud" composable backed by the browser's Web Speech API
 * with chunked utterance playback and automatic cleanup on `stx:navigate`.
 */
export function useReadAloud(options: UseReadAloudOptions = {}): UseReadAloudReturn {
  const synth = typeof globalThis !== 'undefined'
    ? (globalThis as { speechSynthesis?: SpeechSynthesis }).speechSynthesis
    : undefined
  const UtteranceCtor = typeof globalThis !== 'undefined'
    ? (globalThis as { SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance }).SpeechSynthesisUtterance
    : undefined

  const isSupported = ref(Boolean(synth && typeof synth.speak === 'function' && typeof UtteranceCtor === 'function'))
  const isSpeaking = ref(false)
  const rate = ref(Math.max(0.5, Math.min(2, Number(options.rate ?? 1))))
  let cancelled = false

  function stop(): void {
    cancelled = true
    if (synth) {
      try {
        synth.cancel()
      }
      catch {}
    }
    isSpeaking.value = false
  }

  function speak(text: string, overrides: Partial<UseReadAloudOptions> = {}): boolean {
    if (!isSupported.value || !synth || !UtteranceCtor)
      return false
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 6000)
    if (!clean)
      return false

    stop()
    cancelled = false
    const chunks = chunkSpeechText(clean, overrides.chunkLength ?? options.chunkLength ?? 220)
    if (!chunks.length)
      return false

    const lang = resolveLang(overrides.locale ?? options.locale)
    const activeRate = Math.max(0.5, Math.min(2, Number(overrides.rate ?? rate.value)))
    const activePitch = Math.max(0.5, Math.min(2, Number(overrides.pitch ?? options.pitch ?? 1)))

    isSpeaking.value = true
    let index = 0

    const next = (): void => {
      if (cancelled || index >= chunks.length) {
        isSpeaking.value = false
        return
      }
      const utterance = new UtteranceCtor(chunks[index]!)
      utterance.lang = lang
      utterance.rate = activeRate
      utterance.pitch = activePitch
      utterance.onend = () => {
        index += 1
        next()
      }
      utterance.onerror = () => {
        isSpeaking.value = false
      }
      synth.speak(utterance)
    }

    if (typeof globalThis !== 'undefined' && typeof globalThis.addEventListener === 'function')
      globalThis.addEventListener('stx:navigate', stop, { once: true })

    next()
    return true
  }

  function speakElement(selector = 'main', overrides: Partial<UseReadAloudOptions> = {}): boolean {
    if (typeof document === 'undefined')
      return false
    const root = document.querySelector(selector) ?? document.querySelector('main') ?? document.body
    if (!root)
      return false
    const clone = root.cloneNode(true) as HTMLElement
    clone.querySelectorAll('script, style, noscript, svg, nav, [aria-hidden="true"], .sr-only').forEach(el => el.remove())
    return speak(clone.textContent ?? '', overrides)
  }

  return { isSupported, isSpeaking, rate, speak, speakElement, stop }
}
