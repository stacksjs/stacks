import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildFrontendStatic, renderStaticStxTemplate } from '../src/build/frontend-static'

describe('buildFrontendStatic with @stacksjs/stx compiler', () => {
  it('renders TypeScript <script server>, @if, and @foreach via @stacksjs/stx without new Function()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-frontend-static-'))
    const templatePath = join(dir, 'page.stx')
    const outDir = join(dir, 'dist')

    writeFileSync(templatePath, `<script server>
const title: string = 'Stacks Static'
const showBanner: boolean = true
const items: Array<{ label: string }> = [
  { label: 'Fast' },
  { label: 'Typed' },
]
</script>
<!DOCTYPE html>
<html>
<head><title>{{ title }}</title></head>
<body>
  @if(showBanner)
    <h1>{{ title }}</h1>
  @endif
  <ul>
  @foreach(items as item)
    <li>{{ item.label }}</li>
  @endforeach
  </ul>
</body>
</html>
`, 'utf8')

    try {
      const rendered = await renderStaticStxTemplate(templatePath)
      expect(rendered).toContain('<title>Stacks Static</title>')
      expect(rendered).toContain('<h1>Stacks Static</h1>')
      expect(rendered).toContain('<li>Fast</li>')
      expect(rendered).toContain('<li>Typed</li>')
      expect(rendered).not.toContain('@if')
      expect(rendered).not.toContain('@foreach')

      const builtDir = await buildFrontendStatic({ outDir, entryTemplate: templatePath })
      expect(builtDir).toBe(outDir)
      const builtHtml = readFileSync(join(outDir, 'index.html'), 'utf8')
      expect(builtHtml).toContain('<li>Typed</li>')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
