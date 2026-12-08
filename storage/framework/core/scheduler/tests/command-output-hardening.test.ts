import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Schedule } from '../src/schedule'

describe('scheduler command output capture hardening', () => {
  it('creates missing nested parent directories and flushes full stdout/stderr before resolving on close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-sched-out-'))
    const logPath = join(dir, 'nested', 'deep', 'job.log')
    try {
      const task = Schedule.command(`printf "line-1\\nline-2\\nline-3\\n"`).sendOutputTo(logPath)
      const output = await (task as any).task()
      expect(output).toContain('line-1')
      expect(output).toContain('line-3')

      const disk = readFileSync(logPath, 'utf8')
      expect(disk).toBe('line-1\nline-2\nline-3\n')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
