import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TemporaryWorkspaceJournal } from '../../src/temporary-workspaces'

const roots: string[] = []
export interface WorkspaceJournalFixture {
  root: string
  options: { directory: string, temporaryRoot: string, prefix: string }
  journal: TemporaryWorkspaceJournal
}

export function fixture(): WorkspaceJournalFixture {
  const root = mkdtempSync(join(tmpdir(), 'stacks-workspace-journal-'))
  roots.push(root)
  const options = { directory: join(root, 'journal'), temporaryRoot: root, prefix: 'job-' }
  return { root, options, journal: new TemporaryWorkspaceJournal(options) }
}
export function cleanup(): void {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
}
