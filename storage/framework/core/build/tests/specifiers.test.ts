import { expect, test } from 'bun:test'
import { rewriteRelativeTsSpecifiers } from '../src/index'

test('relative .ts specifiers in module imports/exports become .js while non-import literals and .d.ts stay untouched', () => {
  const source = `import { a } from './a.ts'
export * from '../b.tsx'
import './side-effect.ts'
const lazy = () => import('./commands/deploy.ts')
const cfg = './buddy.config.ts'
const glob = ['./*.ts']
const bootstrap = '../../scripts/rpx-daemon-bootstrap.ts'
const manifest = { types: './dist/index.d.ts', glob: './dist/*.d.ts' }
import pkg from 'some-package/file.ts'`
  expect(rewriteRelativeTsSpecifiers(source)).toBe(`import { a } from './a.js'
export * from '../b.js'
import './side-effect.js'
const lazy = () => import('./commands/deploy.js')
const cfg = './buddy.config.ts'
const glob = ['./*.ts']
const bootstrap = '../../scripts/rpx-daemon-bootstrap.ts'
const manifest = { types: './dist/index.d.ts', glob: './dist/*.d.ts' }
import pkg from 'some-package/file.ts'`)
})
