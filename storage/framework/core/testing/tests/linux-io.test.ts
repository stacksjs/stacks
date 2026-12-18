import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  diffLinuxDiskstats,
  DISKSTATS_SECTOR_BYTES,
  parseLinuxDiskstats,
  parseLinuxProcessIo,
  readLinuxDiskstats,
  readLinuxProcessIo,
} from '../src/linux-io'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-linux-io-test-'))
  dirs.push(dir)
  return dir
}

describe('Linux /proc I/O diagnostics (stacksjs/stacks#2986)', () => {
  test('parses /proc/<pid>/io counters and rejects unreadable or incomplete payloads', () => {
    const raw = [
      'rchar: 145820112',
      'wchar: 391040',
      'syscr: 18422',
      'syscw: 941',
      'read_bytes: 125829120',
      'write_bytes: 65536',
      'cancelled_write_bytes: 4096',
    ].join('\n')

    expect(parseLinuxProcessIo(raw)).toEqual({
      rchar: 145_820_112,
      wchar: 391_040,
      syscr: 18_422,
      syscw: 941,
      readBytes: 125_829_120,
      writeBytes: 65_536,
      cancelledWriteBytes: 4_096,
    })
    expect(parseLinuxProcessIo(null)).toBeNull()
    expect(parseLinuxProcessIo('')).toBeNull()
    expect(parseLinuxProcessIo('rchar: 100\nwchar: 20\n')).toBeNull()
    expect(parseLinuxProcessIo('read_bytes: -5\n')).toBeNull()
  })

  test('reads /proc/<pid>/io from a fixture proc root and rejects invalid or missing PIDs', () => {
    const procRoot = tempDir()
    mkdirSync(join(procRoot, '14882'), { recursive: true })
    const raw = 'rchar: 2048\nwchar: 512\nsyscr: 9\nsyscw: 3\nread_bytes: 1048576\nwrite_bytes: 0\ncancelled_write_bytes: 0\n'
    writeFileSync(join(procRoot, '14882', 'io'), raw)

    const snapshot = readLinuxProcessIo(14_882, procRoot)
    expect(snapshot.raw).toBe(raw)
    expect(snapshot.parsed?.readBytes).toBe(1_048_576)

    expect(readLinuxProcessIo(99_999, procRoot)).toEqual({ raw: null, parsed: null })
    expect(readLinuxProcessIo(null, procRoot)).toEqual({ raw: null, parsed: null })
    expect(readLinuxProcessIo(0, procRoot)).toEqual({ raw: null, parsed: null })
    expect(readLinuxProcessIo(-7, procRoot)).toEqual({ raw: null, parsed: null })
    expect(readLinuxProcessIo(12.5, procRoot)).toEqual({ raw: null, parsed: null })
  })

  test('reads >4 KiB /proc/diskstats without truncating block devices past idle loop entries', () => {
    const dir = tempDir()
    const path = join(dir, 'diskstats')
    const lines: string[] = []
    for (let i = 0; i < 90; i++)
      lines.push(`   7      ${i} loop${i} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0`)
    lines.push('   8       0 sda 1000 10 20000 500 300 5 4000 120 0 600 620 0 0 0 0 0 0')
    lines.push(' 259       0 nvme0n1 500 0 10000 200 100 0 2000 80 1 250 280')
    lines.push('malformed line too short')

    const body = `${lines.join('\n')}\n`
    expect(body.length).toBeGreaterThan(4_096)
    writeFileSync(path, body)

    const parsed = readLinuxDiskstats(path)
    expect(parsed).not.toBeNull()
    expect(parsed!.get('sda')?.sectorsRead).toBe(20_000)
    expect(parsed!.get('nvme0n1')?.ioInProgress).toBe(1)
    expect(readLinuxDiskstats(join(dir, 'missing'))).toBeNull()
  })

  test('computes active /proc/diskstats deltas, sorts busiest first, and enforces maxDevices', () => {
    const before = parseLinuxDiskstats([
      '   7       0 loop0 0 0 0 0 0 0 0 0 0 0 0',
      '   8       0 sda 1000 10 20000 500 300 5 4000 120 0 600 620',
      '   8       1 sda1 1000 10 20000 500 300 5 4000 120 0 600 620',
      '   8      16 sdb 50 0 1000 20 10 0 200 10 0 25 30',
    ].join('\n'))

    const after = parseLinuxDiskstats([
      '   7       0 loop0 0 0 0 0 0 0 0 0 0 0 0',
      // 204_800 sectors read = 100 MiB, 24_500 ms io time
      '   8       0 sda 2200 10 224800 24500 320 5 4200 180 2 25100 25620',
      // Counter decrease on sda1 should clamp to 0 rather than produce negatives
      '   8       1 sda1 500 10 10000 200 100 5 1000 50 0 100 100',
      // Smaller write-only activity on sdb
      '   8      16 sdb 50 0 1000 20 30 0 1200 90 0 115 120',
      // Newly appeared device absent from `before` must be skipped
      '   8      32 sdc 999 0 99999 999 0 0 0 0 0 999 999',
    ].join('\n'))

    const delta = diffLinuxDiskstats(before, after, 16)
    expect(delta).toEqual([
      {
        device: 'sda',
        readsCompleted: 1_200,
        readBytes: 204_800 * DISKSTATS_SECTOR_BYTES,
        readTimeMs: 24_000,
        writesCompleted: 20,
        writeBytes: 200 * DISKSTATS_SECTOR_BYTES,
        writeTimeMs: 60,
        ioInProgress: 2,
        ioTimeMs: 24_500,
        weightedIoTimeMs: 25_000,
      },
      {
        device: 'sdb',
        readsCompleted: 0,
        readBytes: 0,
        readTimeMs: 0,
        writesCompleted: 20,
        writeBytes: 1_000 * DISKSTATS_SECTOR_BYTES,
        writeTimeMs: 80,
        ioInProgress: 0,
        ioTimeMs: 90,
        weightedIoTimeMs: 90,
      },
    ])

    expect(diffLinuxDiskstats(before, after, 1)?.map(entry => entry.device)).toEqual(['sda'])
    expect(diffLinuxDiskstats(null, after)).toBeNull()
    expect(diffLinuxDiskstats(before, null)).toBeNull()
  })
})
