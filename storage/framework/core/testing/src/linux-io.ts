import { closeSync, openSync, readSync } from 'node:fs'

/**
 * Bounded Linux `/proc/<pid>/io` and `/proc/diskstats` readers for Chrome
 * startup diagnostics (stacksjs/stacks#2986).
 *
 * When a Linux CI runner spends most of Chrome's startup budget stalled in
 * `io full` pressure, comparing Chrome's own `/proc/<pid>/io` `read_bytes`
 * against the host `/proc/diskstats` delta distinguishes cold page-cache reads
 * by Chrome itself from storage contention caused by another process.
 */

/** Linux `/proc/diskstats` always reports sector counts in 512-byte units. */
export const DISKSTATS_SECTOR_BYTES: number = 512

const MAX_PROCESS_IO_BYTES = 2_048
const MAX_DISKSTATS_BYTES = 65_536

export interface LinuxProcessIo {
  rchar: number
  wchar: number
  syscr: number
  syscw: number
  readBytes: number
  writeBytes: number
  cancelledWriteBytes: number
}

export interface LinuxProcessIoSnapshot {
  raw: string | null
  parsed: LinuxProcessIo | null
}

export interface LinuxDiskstatEntry {
  device: string
  readsCompleted: number
  sectorsRead: number
  readTimeMs: number
  writesCompleted: number
  sectorsWritten: number
  writeTimeMs: number
  ioInProgress: number
  ioTimeMs: number
  weightedIoTimeMs: number
}

export interface LinuxDiskstatDelta {
  device: string
  readsCompleted: number
  readBytes: number
  readTimeMs: number
  writesCompleted: number
  writeBytes: number
  writeTimeMs: number
  ioInProgress: number
  ioTimeMs: number
  weightedIoTimeMs: number
}

function readBoundedText(path: string, maxBytes: number): string | null {
  let fd: number | undefined

  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(maxBytes)
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  }
  catch {
    return null
  }
  finally {
    if (fd !== undefined) {
      try { closeSync(fd) }
      catch {}
    }
  }
}

function nonNegativeInt(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d+$/.test(raw))
    return null

  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) ? parsed : null
}

/**
 * Parse a Linux `/proc/<pid>/io` body. Returns `null` when empty, unreadable,
 * or missing the required `read_bytes` counter.
 */
export function parseLinuxProcessIo(raw: string | null): LinuxProcessIo | null {
  if (!raw)
    return null

  const fields = new Map<string, number>()

  for (const line of raw.split('\n')) {
    const colon = line.indexOf(':')
    if (colon <= 0)
      continue

    const key = line.slice(0, colon).trim()
    const value = nonNegativeInt(line.slice(colon + 1).trim())
    if (value !== null)
      fields.set(key, value)
  }

  const readBytes = fields.get('read_bytes')
  if (readBytes === undefined)
    return null

  return {
    rchar: fields.get('rchar') ?? 0,
    wchar: fields.get('wchar') ?? 0,
    syscr: fields.get('syscr') ?? 0,
    syscw: fields.get('syscw') ?? 0,
    readBytes,
    writeBytes: fields.get('write_bytes') ?? 0,
    cancelledWriteBytes: fields.get('cancelled_write_bytes') ?? 0,
  }
}

/**
 * Read `/proc/<pid>/io` for one owned process without scanning unrelated PIDs.
 */
export function readLinuxProcessIo(pid: number | null, procRoot: string = '/proc'): LinuxProcessIoSnapshot {
  if (pid === null || !Number.isInteger(pid) || pid <= 0)
    return { raw: null, parsed: null }

  const raw = readBoundedText(`${procRoot}/${pid}/io`, MAX_PROCESS_IO_BYTES)
  return { raw, parsed: parseLinuxProcessIo(raw) }
}

/**
 * Parse Linux `/proc/diskstats` rows (fields 1..14 per kernel iostats.rst).
 */
export function parseLinuxDiskstats(raw: string | null): Map<string, LinuxDiskstatEntry> {
  const entries = new Map<string, LinuxDiskstatEntry>()
  if (!raw)
    return entries

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed)
      continue

    const parts = trimmed.split(/\s+/)
    if (parts.length < 14)
      continue

    const device = parts[2]
    if (!device)
      continue

    const readsCompleted = nonNegativeInt(parts[3])
    const sectorsRead = nonNegativeInt(parts[5])
    const readTimeMs = nonNegativeInt(parts[6])
    const writesCompleted = nonNegativeInt(parts[7])
    const sectorsWritten = nonNegativeInt(parts[9])
    const writeTimeMs = nonNegativeInt(parts[10])
    const ioInProgress = nonNegativeInt(parts[11])
    const ioTimeMs = nonNegativeInt(parts[12])
    const weightedIoTimeMs = nonNegativeInt(parts[13])

    if (
      readsCompleted === null
      || sectorsRead === null
      || readTimeMs === null
      || writesCompleted === null
      || sectorsWritten === null
      || writeTimeMs === null
      || ioInProgress === null
      || ioTimeMs === null
      || weightedIoTimeMs === null
    ) {
      continue
    }

    entries.set(device, {
      device,
      readsCompleted,
      sectorsRead,
      readTimeMs,
      writesCompleted,
      sectorsWritten,
      writeTimeMs,
      ioInProgress,
      ioTimeMs,
      weightedIoTimeMs,
    })
  }

  return entries
}

/** Read and parse `/proc/diskstats` with a 64 KiB upper bound. */
export function readLinuxDiskstats(diskstatsPath: string = '/proc/diskstats'): Map<string, LinuxDiskstatEntry> | null {
  const raw = readBoundedText(diskstatsPath, MAX_DISKSTATS_BYTES)
  if (raw === null)
    return null

  return parseLinuxDiskstats(raw)
}

function deltaCounter(after: number, before: number): number {
  return after >= before ? after - before : 0
}

/**
 * Compute per-device I/O deltas between two `/proc/diskstats` snapshots,
 * keeping only devices with observed activity, ordered by busiest first.
 */
export function diffLinuxDiskstats(
  before: ReadonlyMap<string, LinuxDiskstatEntry> | null,
  after: ReadonlyMap<string, LinuxDiskstatEntry> | null,
  maxDevices: number = 16,
): LinuxDiskstatDelta[] | null {
  if (!before || !after)
    return null

  const deltas: LinuxDiskstatDelta[] = []

  for (const [device, end] of after) {
    const start = before.get(device)
    if (!start)
      continue

    const readsCompleted = deltaCounter(end.readsCompleted, start.readsCompleted)
    const readBytes = deltaCounter(end.sectorsRead, start.sectorsRead) * DISKSTATS_SECTOR_BYTES
    const readTimeMs = deltaCounter(end.readTimeMs, start.readTimeMs)
    const writesCompleted = deltaCounter(end.writesCompleted, start.writesCompleted)
    const writeBytes = deltaCounter(end.sectorsWritten, start.sectorsWritten) * DISKSTATS_SECTOR_BYTES
    const writeTimeMs = deltaCounter(end.writeTimeMs, start.writeTimeMs)
    const ioTimeMs = deltaCounter(end.ioTimeMs, start.ioTimeMs)
    const weightedIoTimeMs = deltaCounter(end.weightedIoTimeMs, start.weightedIoTimeMs)
    const ioInProgress = end.ioInProgress

    if (
      readsCompleted === 0
      && readBytes === 0
      && readTimeMs === 0
      && writesCompleted === 0
      && writeBytes === 0
      && writeTimeMs === 0
      && ioTimeMs === 0
      && ioInProgress === 0
    ) {
      continue
    }

    deltas.push({
      device,
      readsCompleted,
      readBytes,
      readTimeMs,
      writesCompleted,
      writeBytes,
      writeTimeMs,
      ioInProgress,
      ioTimeMs,
      weightedIoTimeMs,
    })
  }

  deltas.sort((a, b) =>
    (b.ioTimeMs - a.ioTimeMs)
    || ((b.readBytes + b.writeBytes) - (a.readBytes + a.writeBytes))
    || a.device.localeCompare(b.device),
  )

  return deltas.slice(0, Math.max(0, maxDevices))
}
