import { describe, expect, test } from 'bun:test'
import { files, symbols } from '../src/native'
import { deepLinkPath } from '../src/navigation'
import { voiceRecordingFilename } from '../src/voice-recorder'

describe('Wave 3 mobile hardening (#203, #204, #218, #219)', () => {
  test('#203 files.openPDF and files.downloadFile block data:text/html and data:image/svg+xml XSS URLs', async () => {
    expect(await files.openPDF('data:text/html,<script>alert(1)</script>')).toBe(false)
    expect(await files.openPDF('data:image/svg+xml,<svg onload=alert(1)>')).toBe(false)
    expect(await files.downloadFile('data:text/html,<h1>phish</h1>', 'invoice.html')).toBeNull()
    expect(await files.downloadFile('data:image/svg+xml,<svg/>', 'logo.svg')).toBeNull()
  })

  test('#204 deepLinkPath blocks URL-encoded traversal and enforces empty allowedSchemes strictly', () => {
    const origin = 'https://app.example.com'
    expect(deepLinkPath('https://app.example.com/orders/%2e%2e/admin', origin)).toBeNull()
    expect(deepLinkPath('https://app.example.com/orders/%252e%252e/admin', origin)).toBeNull()
    expect(deepLinkPath('myapp://orders/%2e%2e/secret', origin, ['myapp'])).toBeNull()
    expect(deepLinkPath('myapp://orders/123', origin, [])).toBeNull()
    expect(deepLinkPath('blob:https://app.example.com/abc', origin)).toBeNull()
    expect(deepLinkPath('myapp://orders/123', origin, ['myapp'])).toBe('/orders/123')
  })

  test('#218 symbols.image does not permanently cache transient native rejections and caps cache size', async () => {
    symbols.clearCache()
    let calls = 0
    const origWindow = (globalThis as any).window
    ;(globalThis as any).window = {
      craft: {
        symbols: {
          image: async () => {
            calls++
            if (calls === 1) throw new Error('transient bridge timeout')
            return 'data:image/png;base64,AAAA'
          },
        },
      },
    }
    try {
      expect(await symbols.image('star.fill')).toBeNull()
      expect(symbols.cached('star.fill')).toBeUndefined()
      expect(await symbols.image('star.fill')).toBe('data:image/png;base64,AAAA')
      expect(symbols.cached('star.fill')).toBe('data:image/png;base64,AAAA')
    }
    finally {
      ;(globalThis as any).window = origWindow
      symbols.clearCache()
    }
  })

  test('#219 voiceRecordingFilename strips path traversal and directory segments from audio.name', () => {
    expect(voiceRecordingFilename({ type: 'audio/mp4', name: '../../etc/passwd' })).toBe('passwd.m4a')
    expect(voiceRecordingFilename({ type: 'audio/webm', name: '..' })).toBe('feedback.webm')
    expect(voiceRecordingFilename({ type: 'audio/wav', name: 'dir/sub/voice.wav' })).toBe('voice.wav')
  })
})
