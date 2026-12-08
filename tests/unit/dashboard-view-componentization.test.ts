import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const routeRoot = resolve('storage/framework/defaults/views/dashboard')

function routeFiles(directory: string): string[] {
  const files: string[] = []

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory())
      files.push(...routeFiles(path))
    else if (path.endsWith('.stx'))
      files.push(path)
  }

  return files
}

describe('dashboard view componentization', () => {
  test('keeps every dashboard route as a thin component mount', () => {
    const routes = routeFiles(routeRoot)
      .filter(path => !path.includes('/layouts/'))
    const failures: string[] = []

    for (const path of routes) {
      const source = readFileSync(path, 'utf8')
      const route = relative(routeRoot, path)
      const lineCount = source.trimEnd().split('\n').length
      const scripts = [...source.matchAll(/<script(?:\s[^>]*)?>[\s\S]*?<\/script>/g)]
        .map(match => match[0])

      // The two routes that answer an unknown `section` param with a 404 carry
      // that check in their server script, which only the route can run: the
      // status has to be set before the layout renders. Each gets exactly the
      // lines that takes and no more.
      const maximumLines = ({
        'settings/config/[section].stx': 22,
        'sections/[section].stx': 21,
      } as Record<string, number>)[route] ?? 20
      if (lineCount > maximumLines)
        failures.push(`${route}: ${lineCount} lines`)
      if (!/<[A-Z][A-Za-z0-9]*\b/.test(source))
        failures.push(`${route}: no component mount`)

      if (route === '[...all].stx') {
        if (scripts.length !== 1 || !scripts[0].includes('definePageMeta({ status: 404 })'))
          failures.push(`${route}: missing native 404 page metadata`)
      }
      // A section landing picks its hub from the `section` route param on the
      // server, which only the route can see, and answers a section that does
      // not exist with a 404; the landing itself is a component.
      else if (route === 'sections/[section].stx') {
        if (scripts.length !== 1 || !scripts[0].includes('params.section') || !scripts[0].includes('setResponseStatus(404)'))
          failures.push(`${route}: its script should only read the section param and set the not-found status`)
        if (!source.includes('<DashboardSectionLanding :hub="hub" />') || !source.includes('<NotFoundDashboard />'))
          failures.push(`${route}: the landing and the not-found page should each be a component mount`)
      }
      else if (route === 'settings/config/[section].stx') {
        if (scripts.length !== 1 || !scripts[0].includes('params.section') || !scripts[0].includes('setResponseStatus(404)'))
          failures.push(`${route}: missing server-side section selection or not-found status`)
      }
      else if (route === 'github-issues.stx') {
        if (scripts.length !== 1 || !scripts[0].includes('dashboardProjectIdentity().enabled'))
          failures.push(`${route}: missing server-side local project gate`)
      }
      else if (scripts.length > 0) {
        failures.push(`${route}: owns route script`)
      }
    }

    expect(routes.length).toBeGreaterThan(100)
    expect(failures).toEqual([])
  })
})
