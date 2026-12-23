import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadEveryModel, loadModelRegistry } from '../src/model-registry'

test('a model that cannot be loaded stops the work instead of being left out of it', async () => {
  const userRoot = await mkdtemp(join(tmpdir(), 'stacks-models-'))
  try {
    await writeFile(join(userRoot, 'Account.ts'), `export default { name: 'Account', table: 'accounts' }`)
    expect(Object.keys(await loadEveryModel({ userRoot }))).toEqual(['Account'])

    await writeFile(join(userRoot, 'Patient.ts'), `import '@example/not-installed'\nexport default { name: 'Patient', table: 'patients' }`)
    expect(Object.keys(await loadModelRegistry({ userRoot }))).toEqual(['Account'])
    await expect(loadEveryModel({ userRoot })).rejects.toThrow(/Could not load 1 model.*\n.*Patient\.ts/)
  }
  finally {
    await rm(userRoot, { recursive: true, force: true })
  }
})
