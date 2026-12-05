import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectAudio } from '../src'

function makeWavHeader(sampleRate: number, channels: number, bitDepth: number, dataSize: number): Uint8Array {
  const blockAlign = channels * (bitDepth / 8)
  const buf = new Uint8Array(44)
  const view = new DataView(buf.buffer)
  buf.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  view.setUint32(4, 36 + dataSize, true)
  buf.set([0x57, 0x41, 0x56, 0x45], 8) // WAVE
  buf.set([0x66, 0x6D, 0x74, 0x20], 12) // fmt
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitDepth, true)
  buf.set([0x64, 0x61, 0x74, 0x61], 36) // data
  view.setUint32(40, dataSize, true)
  return buf
}

function makeFlacHeader(sampleRate: number, channels: number, bitDepth: number, totalSamples: number): Uint8Array {
  const buf = new Uint8Array(42)
  buf.set([0x66, 0x4C, 0x61, 0x43], 0) // fLaC
  buf[4] = 0x80 // last metadata block, type 0 (STREAMINFO)
  buf[7] = 34
  const base = 18
  const ch = (channels - 1) & 0x07
  const bps = (bitDepth - 1) & 0x1F
  buf[base] = (sampleRate >> 12) & 0xFF
  buf[base + 1] = (sampleRate >> 4) & 0xFF
  buf[base + 2] = ((sampleRate & 0x0F) << 4) | (ch << 1) | ((bps >> 4) & 0x01)
  buf[base + 3] = ((bps & 0x0F) << 4) | (Math.floor(totalSamples / 0x100000000) & 0x0F)
  new DataView(buf.buffer).setUint32(base + 4, totalSamples >>> 0, false)
  return buf
}

describe('Round 7 — Bounded audio header inspection for large files', () => {
  test('inspects multi-megabyte sparse WAV and FLAC files via bounded header reads without loading full file into RAM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-r7-audio-'))
    try {
      // 32 MiB sparse WAV file (16-bit stereo 48kHz -> 192,000 bytes/s)
      const wavDataSize = 32 * 1024 * 1024
      const wavPath = join(dir, 'huge.wav')
      writeFileSync(wavPath, makeWavHeader(48000, 2, 16, wavDataSize))
      truncateSync(wavPath, 44 + wavDataSize)

      const wavInfo = await inspectAudio(wavPath)
      expect(wavInfo).not.toBeNull()
      expect(wavInfo!.format).toBe('wav')
      expect(wavInfo!.sampleRate).toBe(48000)
      expect(wavInfo!.channels).toBe(2)
      expect(wavInfo!.bitDepth).toBe(16)
      expect(wavInfo!.bytes).toBe(44 + wavDataSize)
      expect(wavInfo!.duration).toBeCloseTo(wavDataSize / (48000 * 4), 2)

      // 32 MiB sparse FLAC file
      const flacPath = join(dir, 'huge.flac')
      const totalSamples = 48000 * 60 // 60 seconds
      writeFileSync(flacPath, makeFlacHeader(48000, 2, 24, totalSamples))
      truncateSync(flacPath, 32 * 1024 * 1024)

      const flacInfo = await inspectAudio(flacPath)
      expect(flacInfo).not.toBeNull()
      expect(flacInfo!.format).toBe('flac')
      expect(flacInfo!.sampleRate).toBe(48000)
      expect(flacInfo!.channels).toBe(2)
      expect(flacInfo!.bitDepth).toBe(24)
      expect(flacInfo!.duration).toBe(60)
      expect(flacInfo!.bytes).toBe(32 * 1024 * 1024)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
