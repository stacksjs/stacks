import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkRouteFileHygiene } from '../src/doctor-checks'

describe('checkRouteFileHygiene()', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stacks-route-hygiene-'))
    mkdirSync(join(root, 'routes'), { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('passes when route files use clean 1-line Action registrations', () => {
    writeFileSync(join(root, 'routes/api.ts'), `import { route } from '@stacksjs/router'

route.get('/projects', 'Actions/Projects/ListProjectsAction').middleware('auth')
route.post('/projects', 'Actions/Projects/CreateProjectAction').middleware('auth')
route.health({ app: 'bughq' })
`)

    const result = checkRouteFileHygiene({ cwd: root })
    expect(result.status).toBe('pass')
    expect(result.message).toContain('1 route file(s)')
  })

  test('warns on multi-line inline route handlers and relative defaults imports', () => {
    writeFileSync(join(root, 'routes/projects.ts'), `import { route } from '@stacksjs/router'
import defaults from '../storage/framework/defaults/app/Routes'

route.post('/projects', async (request) => {
  const name = request.get('name')
  const a = 1
  const b = 2
  const c = 3
  const d = 4
  const e = 5
  return Response.json({ name, a, b, c, d, e, defaults })
})
`)

    const result = checkRouteFileHygiene({ cwd: root })
    expect(result.status).toBe('warn')
    expect(result.message).toContain('routes/projects.ts')
    expect(result.message).toContain('1 multi-line inline handler(s)')
    expect(result.message).toContain('@stacksjs/defaults/*')
  })
})
