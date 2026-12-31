import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'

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

function splitLongSentence(sentence: string, maxLen: number): string[] {
  const parts: string[] = []
  const words = sentence.split(/\s+/).filter(Boolean)
  let current = ''

  for (const word of words) {
    if (word.length > maxLen) {
      if (current) {
        parts.push(current)
        current = ''
      }

      for (let i = 0; i < word.length; i += maxLen) {
        const piece = word.slice(i, i + maxLen)
        if (piece.length === maxLen)
          parts.push(piece)
        else
          current = piece
      }
      continue
    }

    const candidate = current ? `${current} ${word}` : word

    if (candidate.length <= maxLen) {
      current = candidate
    }
    else {
      if (current)
        parts.push(current)
      current = word
    }
  }

  if (current)
    parts.push(current)

  return parts
}

function chunkSpeechText(text: string, maxLen = 220): string[] {
  const limit = Math.max(1, Math.floor(maxLen))
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean)
  const chunks: string[] = []
  let current = ''

  for (const sentence of sentences) {
    if (sentence.length > limit) {
      if (current) {
        chunks.push(current)
        current = ''
      }

      const pieces = splitLongSentence(sentence, limit)
      for (let i = 0; i < pieces.length - 1; i++)
        chunks.push(pieces[i]!)
      current = pieces[pieces.length - 1] ?? ''
      continue
    }

    const candidate = current ? `${current} ${sentence}` : sentence

    if (candidate.length <= limit) {
      current = candidate
    }
    else {
      if (current)
        chunks.push(current)
      current = sentence
    }
  }

  if (current)
    chunks.push(current)
  return chunks
}

/**
 * Accessible "Read Aloud" composable backed by the browser's Web Speech API
 * with chunked utterance playback and automatic cleanup on `stx:navigate` and unmount.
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
    if (typeof globalThis !== 'undefined' && typeof globalThis.removeEventListener === 'function')
      globalThis.removeEventListener('stx:navigate', stop)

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

  try {
    onUnmounted(stop)
  }
  catch {
    // Not in a component context
  }

  return { isSupported, isSpeaking, rate, speak, speakElement, stop }
}
