import { existsSync, mkdirSync } from 'node:fs'
import { dirname, relative } from 'node:path'
import process from 'node:process'
import { italic } from '@stacksjs/cli'
import { log } from '@stacksjs/logging'
import { projectPath } from '@stacksjs/path'
import { writeTextFile } from '@stacksjs/storage'

/**
 * The one place a `make:*` file reaches the disk.
 *
 * Every generator writes through here, so `--dry-run` and the refusal to
 * replace a file somebody already wrote hold for all of them.
 */

let isDryRun = false

/** The buddy CLI turns this on for `--dry-run` before it calls a generator. */
export function setDryRun(enabled: boolean): void {
  isDryRun = Boolean(enabled)
}

export function isDryRunActive(): boolean {
  return isDryRun
}

export class ScaffoldExistsError extends Error {
  constructor(readonly path: string) {
    super(`${relative(projectPath(), path) || path} already exists. Pass --force to overwrite it.`)
    this.name = 'ScaffoldExistsError'
  }
}

export interface ScaffoldWriteOptions {
  /** Replace a file that is already there. */
  force?: boolean
}

/** Throw unless every one of `paths` is free, so a set of files is written whole or not at all. */
export function assertScaffoldable(paths: string[], options: ScaffoldWriteOptions = {}): void {
  if (options.force || isDryRun)
    return

  const taken = paths.find(path => existsSync(path))
  if (taken)
    throw new ScaffoldExistsError(taken)
}

/** Write a generated file, or show it when this is a dry run. */
export async function writeScaffold(path: string, data: string, options: ScaffoldWriteOptions = {}): Promise<void> {
  if (isDryRun) {
    const lines = data.split('\n')
    const preview = lines.slice(0, 60).map(line => `  ${line}`).join('\n')
    const truncated = lines.length > 60 ? `\n  ${italic(`… ${lines.length - 60} more lines elided`)}` : ''
    const verb = existsSync(path) ? (options.force ? 'overwrite' : 'refuse to overwrite') : 'write'
    log.info(`[dry-run] would ${verb} ${path} (${lines.length} lines)`)
    process.stdout.write(`${preview}${truncated}\n\n`)
    return
  }

  assertScaffoldable([path], options)
  mkdirSync(dirname(path), { recursive: true })
  await writeTextFile({ path, data })
}
