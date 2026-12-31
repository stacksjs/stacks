import type { Collector } from '../collectors'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { config } from '@stacksjs/config'
import pkg from '../../package.json'
import { redact } from '../redact'
import { environmentName } from '../state'

/** Branch and commit, read from `.git` directly: no process is spawned per boot. */
export function readGitHead(root: string): { branch?: string, sha?: string } {
  try {
    let gitDir = join(root, '.git')
    if (!existsSync(gitDir))
      return {}
    // A worktree's `.git` is a file that points at the real directory.
    if (statSync(gitDir).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, 'utf8'))
      if (!pointer)
        return {}

      gitDir = resolve(root, pointer[1]!.trim())
    }

    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
    const ref = /^ref:\s*(.+)$/.exec(head)
    if (!ref)
      return { sha: head.slice(0, 12) }

    const branch = ref[1]!.replace(/^refs\/heads\//, '')
    // Refs live in the common directory, which for a worktree is elsewhere.
    const commonFile = join(gitDir, 'commondir')
    const commonDir = existsSync(commonFile) ? resolve(gitDir, readFileSync(commonFile, 'utf8').trim()) : gitDir

    for (const dir of [gitDir, commonDir]) {
      const loose = join(dir, ref[1]!)
      if (existsSync(loose))
        return { branch, sha: readFileSync(loose, 'utf8').trim().slice(0, 12) }
    }

    const packed = join(commonDir, 'packed-refs')

    if (existsSync(packed)) {
      const line = readFileSync(packed, 'utf8').split('\n').find(entry => entry.endsWith(` ${ref[1]}`))
      if (line)
        return { branch, sha: line.slice(0, 12) }
    }

    return { branch }
  }
  catch {
    return {}
  }
}

let git: { branch?: string, sha?: string, at: number } | undefined

function gitHead(): { branch?: string, sha?: string } {
  // A branch changes under a running dev server, so this is not read once.
  if (!git || Date.now() - git.at > 5000)
    git = { ...readGitHead(process.cwd()), at: Date.now() }
  return { branch: git.branch, sha: git.sha }
}

function selectedConfig(): unknown {
  const read = <T>(pick: () => T): T | undefined => {
    try {
      return pick()
    }
    catch {
      return undefined
    }
  }
  const all = config as unknown as Record<string, Record<string, unknown> | undefined>
  return redact({
    app: read(() => ({
      name: all.app?.name,
      env: all.app?.env,
      url: all.app?.url,
      debug: all.app?.debug,
      timezone: all.app?.timezone,
      locale: all.app?.locale,
    })),
    database: read(() => ({ default: all.database?.default })),
    cache: read(() => ({ driver: all.cache?.driver })),
    queue: read(() => ({ default: all.queue?.default })),
    email: read(() => ({ default: all.email?.default, from: all.email?.from })),
    searchEngine: read(() => ({ driver: all.searchEngine?.driver })),
    ports: read(() => all.ports),
  }, { maxDepth: 4 })
}

export const environmentCollector: Collector = {
  name: 'environment',
  label: 'Environment',
  collect(collection) {
    return {
      environment: environmentName({ appEnv: (config as { app?: { env?: string } }).app?.env }) || 'unknown',
      process: collection.process,
      pid: process.pid,
      stacks: pkg.version,
      bun: typeof Bun !== 'undefined' ? Bun.version : undefined,
      platform: `${process.platform} ${process.arch}`,
      git: gitHead(),
      config: selectedConfig(),
    }
  },
}
