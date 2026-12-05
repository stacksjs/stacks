import { NativeFormData } from '@stacksjs/stx/native/runtime/jsc-globals'
import { afterEach, describe, expect, it } from 'bun:test'
import { hasNativeMobileHost, isIosUserAgent } from '../src/bridge'
import { voiceRecordingFilename, voiceRecordingFormData } from '../src/voice-recorder'

describe('@stacksjs/mobile round 4 fixes', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const originalFormData = Object.getOwnPropertyDescriptor(globalThis, 'FormData')

  afterEach(() => {
    if (originalWindow)
      Object.defineProperty(globalThis, 'window', originalWindow)
    else
      Reflect.deleteProperty(globalThis, 'window')
    if (originalNavigator)
      Object.defineProperty(globalThis, 'navigator', originalNavigator)
    else
      Reflect.deleteProperty(globalThis, 'navigator')
    if (originalFormData)
      Object.defineProperty(globalThis, 'FormData', originalFormData)
  })

  describe('iPadOS 13+ desktop-class Safari detection', () => {
    const ipadDesktopUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'

    it('detects Macintosh + maxTouchPoints > 1 as iPad/iOS', () => {
      expect(isIosUserAgent({ userAgent: ipadDesktopUa, platform: 'MacIntel', maxTouchPoints: 5 }, undefined)).toBe(true)
      expect(isIosUserAgent({ userAgent: ipadDesktopUa, platform: 'MacIntel', maxTouchPoints: 0 }, undefined)).toBe(false)
    })

    it('detects Macintosh + ontouchend capability in Craft iPad host without falsely matching macOS desktop', () => {
      const ipadHost = Object.assign(new EventTarget(), {
        webkit: { messageHandlers: { craft: { postMessage() {} } } },
        navigator: { userAgent: ipadDesktopUa, platform: 'MacIntel', maxTouchPoints: 5 },
      })
      Object.defineProperty(globalThis, 'window', { configurable: true, value: ipadHost })
      expect(hasNativeMobileHost()).toBe(true)

      const touchHost = Object.assign(new EventTarget(), {
        webkit: { messageHandlers: { craft: { postMessage() {} } } },
        navigator: { userAgent: ipadDesktopUa, platform: 'MacIntel', maxTouchPoints: 0 },
        ontouchend: null,
      })
      Object.defineProperty(globalThis, 'window', { configurable: true, value: touchHost })
      expect(hasNativeMobileHost()).toBe(true)

      const macDesktopHost = Object.assign(new EventTarget(), {
        webkit: { messageHandlers: { craft: { postMessage() {} } } },
        navigator: { userAgent: ipadDesktopUa, platform: 'MacIntel', maxTouchPoints: 0 },
      })
      Object.defineProperty(globalThis, 'window', { configurable: true, value: macDesktopHost })
      expect(hasNativeMobileHost()).toBe(false)
    })
  })

  describe('extensionless voice recording filenames', () => {
    it('adds a default extension derived from MIME type when filename has no extension', () => {
      expect(voiceRecordingFilename({ type: 'audio/wav' })).toBe('feedback.wav')
      expect(voiceRecordingFilename({ type: 'audio/mp4', name: 'memo' })).toBe('memo.m4a')
      expect(voiceRecordingFilename({ type: 'audio/webm;codecs=opus', name: 'note' })).toBe('note.webm')
      expect(voiceRecordingFilename({ type: '', name: 'recording' })).toBe('recording.m4a')
      expect(voiceRecordingFilename({ type: 'audio/mp4', name: 'voice.' })).toBe('voice.m4a')
      // Preserves existing valid extensions
      expect(voiceRecordingFilename({ type: 'audio/mp4', name: 'custom.wav' })).toBe('custom.wav')
    })

    it('attaches an extensioned filename for browser Blobs and extensionless NativeVoiceFile descriptors', () => {
      const wavBlob = new Blob(['riff'], { type: 'audio/wav' })
      const browserForm = voiceRecordingFormData(wavBlob)
      const uploaded = browserForm.get('audio') as File
      expect(uploaded.name).toBe('feedback.wav')

      const audio = { path: '/private/voice-clip', name: 'voice-clip', type: 'audio/mp4', size: 120, durationSeconds: 3 }
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { craft: { audioRecording: { stop: async () => audio } } },
      })
      Object.defineProperty(globalThis, 'FormData', { configurable: true, value: NativeFormData })
      const nativeForm = voiceRecordingFormData(audio)
      expect(nativeForm.get('audio')).toMatchObject({ path: '/private/voice-clip', name: 'voice-clip.m4a', type: 'audio/mp4' })
    })
  })
})
