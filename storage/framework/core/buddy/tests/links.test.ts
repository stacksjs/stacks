import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { anchorTarget, checkDocsAnchors, checkDocsLinks, checkSidebarLinks, describeBrokenLink, detectGitHubRepoSlug, extractLinks, isFileCaseExact, isSkippableLink, isTrackedPath, navigationLinks, renderedAnchors, resolveCandidates, resolveDocsTarget, selfRepoPath } from '../src/commands/docs/links'

describe('docs link checker (stacksjs/stacks#2056)', () => {
  describe('isSkippableLink', () => {
    it('skips external, mail/tel, anchors, protocol-relative, and templated links', () => {
      for (const target of ['https://x.com', 'http://x.com', 'mailto:a@b.c', 'tel:123', '#section', '//cdn.example.com/x', '{{ url }}', 'data:image/png;base64,AAAA', ''])
        expect(isSkippableLink(target)).toBe(true)
    })

    it('does not skip internal relative or absolute links', () => {
      for (const target of ['./foo.md', '../bar/baz.md', '/guide/intro', 'sibling.md'])
        expect(isSkippableLink(target)).toBe(false)
    })
  })

  describe('extractLinks', () => {
    it('extracts inline links with 1-based line numbers', () => {
      const md = 'intro\n\nsee [a](./a.md) and [b](../b.md)\n'
      expect(extractLinks(md)).toEqual([
        { target: './a.md', line: 3 },
        { target: '../b.md', line: 3 },
      ])
    })

    it('strips an optional link title', () => {
      expect(extractLinks('[x](/guide/x "The X page")')).toEqual([{ target: '/guide/x', line: 1 }])
    })

    it('ignores links inside fenced code blocks', () => {
      const md = '```md\n[x](./nope.md)\n```\n[y](./yes.md)\n'
      expect(extractLinks(md)).toEqual([{ target: './yes.md', line: 4 }])
    })

    it('ignores links inside inline code spans', () => {
      expect(extractLinks('use `[x](./nope.md)` but link [y](./yes.md)')).toEqual([{ target: './yes.md', line: 1 }])
    })

    it('ignores links inside HTML comments while preserving line numbers', () => {
      const md = 'line1\n<!-- ![x](./commented.png) -->\nreal [y](./y.md)\n'
      expect(extractLinks(md)).toEqual([{ target: './y.md', line: 3 }])
    })

    it('handles a multi-line HTML comment', () => {
      const md = '<!--\n[x](./a.md)\n-->\n[y](./b.md)\n'
      expect(extractLinks(md)).toEqual([{ target: './b.md', line: 4 }])
    })
  })

  describe('resolveCandidates', () => {
    const docsRoot = '/docs'
    const fileDir = '/docs/guide/components'

    it('resolves a relative link against the file directory', () => {
      expect(resolveCandidates('./tabs.md', fileDir, docsRoot)).toEqual(['/docs/guide/components/tabs.md'])
    })

    it('resolves an absolute link against the docs root', () => {
      expect(resolveCandidates('/guide/intro.md', fileDir, docsRoot)).toContain('/docs/guide/intro.md')
    })

    // BunPress copies `docs/public/**` to the site root, so an absolute link is
    // served from either root. Only checking `docsRoot` reported every link to
    // a static asset as broken.
    it('also resolves an absolute link against docs/public', () => {
      expect(resolveCandidates('/diagrams/x/light.png', fileDir, docsRoot)).toContain('/docs/public/diagrams/x/light.png')
    })

    it('offers .html and index.html candidates under docs/public for a clean URL', () => {
      const candidates = resolveCandidates('/diagrams/x', fileDir, docsRoot)
      expect(candidates).toContain('/docs/public/diagrams/x/index.html')
      expect(candidates).toContain('/docs/public/diagrams/x.html')
      // The markdown root still offers its own clean-URL candidates.
      expect(candidates).toContain('/docs/diagrams/x.md')
    })

    it('does not offer .md candidates under docs/public, which serves files as-is', () => {
      expect(resolveCandidates('/diagrams/x', fileDir, docsRoot)).not.toContain('/docs/public/diagrams/x.md')
    })

    it('offers .md and index.md candidates for an extensionless (clean-URL) link', () => {
      expect(resolveCandidates('../intro', fileDir, docsRoot)).toEqual([
        '/docs/guide/intro',
        '/docs/guide/intro.md',
        '/docs/guide/intro/index.md',
      ])
    })

    it('offers the .md source for an .html link', () => {
      const candidates = resolveCandidates('./api.html', fileDir, docsRoot)
      expect(candidates).toContain('/docs/guide/components/api.md')
    })

    it('strips the anchor before resolving', () => {
      expect(resolveCandidates('./tabs.md#usage', fileDir, docsRoot)).toEqual(['/docs/guide/components/tabs.md'])
    })

    it('returns no candidates for a pure anchor', () => {
      expect(resolveCandidates('#usage', fileDir, docsRoot)).toEqual([])
    })
  })
})

/**
 * A GitHub URL pointing back at this repository is an internal link wearing an
 * external costume: it resolves against the working tree with no network call,
 * and it goes stale exactly when a file moves.
 *
 * `docs/bootcamp/desktop.md` linked to
 * `github.com/stacksjs/stacks/blob/main/protocol/evidence/desktop-support.json`
 * as the evidence behind its support-status claims, long after that evidence
 * moved to the stacksjs/protocol repository. Both links 404'd — and a dead
 * evidence link under a claim about what is supported is worse than no link.
 */
describe('selfRepoPath', () => {
  it('extracts the path from a blob URL for this repo', () => {
    expect(selfRepoPath('https://github.com/stacksjs/stacks/blob/main/docs/index.md')).toBe('docs/index.md')
  })

  it('handles tree and raw URLs, and any ref', () => {
    expect(selfRepoPath('https://github.com/stacksjs/stacks/tree/main/storage')).toBe('storage')
    expect(selfRepoPath('https://github.com/stacksjs/stacks/raw/v0.74.1/README.md')).toBe('README.md')
  })

  it('drops a line anchor or query, which are not part of the path', () => {
    expect(selfRepoPath('https://github.com/stacksjs/stacks/blob/main/config/app.ts#L12')).toBe('config/app.ts')
    expect(selfRepoPath('https://github.com/stacksjs/stacks/blob/main/config/app.ts?plain=1')).toBe('config/app.ts')
  })

  it('leaves another repository alone, which is genuinely external', () => {
    // The fix for the stale links pointed HERE, and it must stay out of scope.
    expect(selfRepoPath('https://github.com/stacksjs/protocol/blob/main/evidence/craft.json')).toBeNull()
    expect(selfRepoPath('https://github.com/stacksjs/stx/blob/main/README.md')).toBeNull()
  })

  it('leaves non-GitHub and non-blob URLs alone', () => {
    expect(selfRepoPath('https://stacksjs.com/docs')).toBeNull()
    expect(selfRepoPath('https://github.com/stacksjs/stacks/issues/2059')).toBeNull()
    expect(selfRepoPath('/guide/intro')).toBeNull()
  })
})

/**
 * Self-repo links resolve against what git TRACKS, not against the working
 * tree, because the URL is a link to GitHub: a file only one machine has does
 * not exist at that URL for anyone else.
 *
 * This check's own first CI run proved the point. `docs/skills/design/
 * technical-diagrams.md` linked to a `.DS_Store` inside a skill directory —
 * macOS creates that file, so it resolved on the author's machine and 404'd
 * for every reader, and CI was the first thing to say so.
 */
describe('isTrackedPath', () => {
  const tracked = new Set(['docs/index.md', 'storage/framework/core/buddy/src/cli.ts'])

  it('accepts a tracked file', () => {
    expect(isTrackedPath('docs/index.md', tracked)).toBe(true)
  })

  it('accepts a tracked directory, which /tree/ links point at', () => {
    expect(isTrackedPath('storage/framework/core', tracked)).toBe(true)
    expect(isTrackedPath('storage/framework/core/', tracked)).toBe(true)
  })

  it('rejects a path git does not track, even if the machine has the file', () => {
    // The .DS_Store case: present locally, absent for every reader.
    expect(isTrackedPath('storage/framework/core/buddy/.DS_Store', tracked)).toBe(false)
  })

  it('does not treat a partial segment match as a directory', () => {
    // `docs/ind` is a prefix of `docs/index.md` as a STRING but not as a path.
    expect(isTrackedPath('docs/ind', tracked)).toBe(false)
  })
})

/**
 * Case matters, at every segment.
 *
 * macOS's filesystem is case-insensitive by default, so `existsSync` reports
 * that `docs/Basics/components.md` exists when only `docs/basics/…` does. The
 * link then 404s on the deployed site, whose filesystem is not — the author is
 * the one person who cannot see it.
 *
 * Checking only the FILENAME's case is not enough and was measured to be not
 * enough: `readdirSync('docs/Basics')` lists `docs/basics` on such a volume, so
 * a wrong-cased directory sails through. The walk has to start at the root.
 */
describe('isFileCaseExact', () => {
  const root = resolve(import.meta.dir, '../../../../..')

  it('accepts a real path with the right case', () => {
    expect(isFileCaseExact(join(root, 'docs/index.md'), root)).toBe(true)
  })

  it('rejects a wrong-cased filename', () => {
    expect(isFileCaseExact(join(root, 'docs/Index.md'), root)).toBe(false)
  })

  it('rejects a wrong-cased directory, which the filename-only check allowed', () => {
    expect(isFileCaseExact(join(root, 'Docs/index.md'), root)).toBe(false)
  })

  it('rejects a path that does not exist at all', () => {
    expect(isFileCaseExact(join(root, 'docs/definitely-not-here.md'), root)).toBe(false)
  })
})

describe('consumer app docs link checking', () => {
  it('resolves relative static asset links against docs/public too', () => {
    const candidates = resolveCandidates(
      '../../../runs/2026/restaurant/account.png',
      '/app/docs/stories/runs/2026/restaurant',
      '/app/docs',
    )
    expect(candidates).toContain('/app/docs/stories/runs/2026/restaurant/account.png')
    expect(candidates).toContain('/app/docs/public/stories/runs/2026/restaurant/account.png')
  })

  it('targets a consumer application docs folder instead of the framework checkout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-app-docs-'))
    try {
      mkdirSync(join(dir, 'docs/guide'), { recursive: true })
      mkdirSync(join(dir, 'docs/public/stories/runs/r1/demo'), { recursive: true })
      mkdirSync(join(dir, 'docs/stories/runs/r1/demo'), { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name: 'demo-app',
        repository: { type: 'git', url: 'git+https://github.com/acme/demo-app.git' },
      }))
      writeFileSync(join(dir, 'docs/index.md'), '[Guide](/guide/start)\n')
      writeFileSync(join(dir, 'docs/guide/start.md'), 'See [missing](/guide/nope)\n')
      writeFileSync(join(dir, 'docs/public/stories/runs/r1/demo/shot.png'), 'png')
      writeFileSync(join(dir, 'docs/stories/runs/r1/demo/index.md'), '![Shot](../../../runs/r1/demo/shot.png)\n')

      expect(resolveDocsTarget(dir)).toEqual({ repoRoot: resolve(dir), docsRoot: resolve(dir, 'docs') })
      expect(detectGitHubRepoSlug(dir)).toBe('acme/demo-app')

      const broken = checkDocsLinks(resolve(dir, 'docs'), resolve(dir))
      expect(broken).toEqual([
        { file: 'guide/start.md', line: 1, target: '/guide/nope' },
      ])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** A throwaway repository holding the given files, removed after `use`. */
async function withTree(files: Record<string, string>, use: (root: string, docs: string) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'stacks-docs-links-'))
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    }
    await use(root, join(root, 'docs'))
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/**
 * A page that exists is not enough. `/security/authorization#gates` passed for
 * as long as the page existed, so renaming the heading broke every link to it
 * with CI still green (stacksjs/stacks#3658).
 */
describe('anchors', () => {
  it('resolves an anchored link to its page and its decoded anchor', async () => {
    await withTree({ 'docs/a.md': '# A\n', 'docs/guide/b.md': '# B\n' }, (root, docs) => {
      const from = join(docs, 'a.md')
      expect(anchorTarget('/guide/b#setup', from, docs, root)).toEqual({ page: join(docs, 'guide/b.md'), anchor: 'setup' })
      expect(anchorTarget('./guide/b.md#over%20there', from, docs, root)).toEqual({ page: join(docs, 'guide/b.md'), anchor: 'over there' })
      expect(anchorTarget('#here', from, docs, root)).toEqual({ page: from, anchor: 'here' })
    })
  })

  it('has nothing to check without an anchor, off the site, or when the page is missing', async () => {
    await withTree({ 'docs/a.md': '# A\n', 'docs/guide/b.md': '# B\n' }, (root, docs) => {
      const from = join(docs, 'a.md')
      expect(anchorTarget('/guide/b', from, docs, root)).toBeNull()
      expect(anchorTarget('/guide/b#', from, docs, root)).toBeNull()
      expect(anchorTarget('https://example.com/#setup', from, docs, root)).toBeNull()
      // checkDocsLinks reports the missing page; the anchor has nothing to be checked against.
      expect(anchorTarget('/guide/missing#setup', from, docs, root)).toBeNull()
    })
  })

  // BunPress's TOC extractor is not a stand-in for the page: it counts a
  // heading inside a code fence and ignores a `{#custom}` id.
  it('takes ids from the rendered page, not from the heading text', async () => {
    const anchors = await renderedAnchors([
      '# Title',
      '## Plain heading',
      '## Renamed {#kept-id}',
      '```md',
      '## Inside a fence',
      '```',
      '<div id="raw-html"></div>',
      '<a name="named"></a>',
    ].join('\n'), tmpdir())

    for (const id of ['plain-heading', 'kept-id', 'raw-html', 'named'])
      expect(anchors.has(id)).toBe(true)
    expect(anchors.has('inside-a-fence')).toBe(false)
    expect(anchors.has('renamed-kept-id')).toBe(false)
  })

  it('reports each anchor its page does not render, and passes the ones it does', async () => {
    await withTree({
      'docs/a.md': [
        '# A',
        '',
        '## Here',
        '',
        '[ok](/guide/b#setup) [gone](/guide/b#teardown)',
        '[same](#here) [nowhere](#nowhere)',
        '[relative](./guide/b.md#setup) [page only](/guide/b)',
      ].join('\n'),
      'docs/guide/b.md': '# B\n\n## Setup\n',
    }, async (root, docs) => {
      expect(await checkDocsAnchors(docs, root)).toEqual([
        { file: 'a.md', line: 5, target: '/guide/b#teardown', reason: 'no such anchor on that page' },
        { file: 'a.md', line: 6, target: '#nowhere', reason: 'no such anchor on that page' },
      ])
    })
  })
})

/**
 * The sidebar and nav in `config/docs.ts` are links too, and nothing read them:
 * an entry for a moved or unwritten page shipped unnoticed (stacksjs/stacks#3658).
 */
describe('sidebar and nav', () => {
  it('collects every link under the sidebar and nav, wherever the config puts them', () => {
    const links = navigationLinks({
      head: [['link', { rel: 'icon', href: '/icon.svg' }]],
      nav: [
        { text: 'Docs', link: '/docs' },
        { text: 'More', items: [{ text: 'Team', link: '/team' }], footer: { text: 'All', link: '/all' } },
      ],
      sidebar: [{ text: 'Top', link: '/top' }],
      themeConfig: {
        sidebar: { '/': [{ text: 'Theme', items: [{ text: 'T', link: '/theme' }] }] },
        socialLinks: [{ icon: 'github', link: 'https://github.com/stacksjs/stacks' }],
      },
      markdown: { sidebar: { '/': [{ text: 'Group', items: [{ text: 'Nested', items: [{ text: 'D', link: '/deep' }] }] }] } },
    })

    expect(links.sort()).toEqual(['/all', '/deep', '/docs', '/team', '/theme', '/top'])
  })

  it('reports an entry with no page, or with an anchor its page lacks, at its line in config/docs.ts', async () => {
    await withTree({
      'docs/index.md': '# Home\n',
      'docs/guide/b.md': '# B\n\n## Setup\n',
      'config/docs.ts': [
        'export default {',
        '  nav: [{ text: \'Home\', link: \'/\' }],',
        '  markdown: {',
        '    sidebar: {',
        '      \'/\': [{',
        '        text: \'Guide\',',
        '        items: [',
        '          { text: \'B\', link: \'/guide/b\' },',
        '          { text: \'Setup\', link: \'/guide/b#setup\' },',
        '          { text: \'Gone\', link: \'/guide/gone\' },',
        '          { text: \'Teardown\', link: \'/guide/b#teardown\' },',
        '          { text: \'Site\', link: \'https://example.com\' },',
        '        ],',
        '      }],',
        '    },',
        '  },',
        '}',
        '',
      ].join('\n'),
    }, async (root, docs) => {
      expect(await checkSidebarLinks(docs, root)).toEqual([
        { file: 'config/docs.ts', line: 10, target: '/guide/gone', reason: 'no page' },
        { file: 'config/docs.ts', line: 11, target: '/guide/b#teardown', reason: 'no such anchor on that page' },
      ])
    })
  })

  // A check that silently did not run reads exactly like one that passed.
  it('reports a config/docs.ts that does not load, instead of passing it', async () => {
    await withTree({
      'docs/index.md': '# Home\n',
      'config/docs.ts': 'throw new Error(\'the config is broken\')\nexport default {}\n',
    }, async (root, docs) => {
      const broken = await checkSidebarLinks(docs, root)
      expect(broken).toHaveLength(1)
      expect(broken[0]).toMatchObject({ file: 'config/docs.ts', line: 0, target: '' })
      expect(broken[0]!.reason).toContain('the config is broken')
    })
  })

  it('has nothing to check without a config/docs.ts', async () => {
    await withTree({ 'docs/index.md': '# Home\n' }, async (root, docs) => {
      expect(await checkSidebarLinks(docs, root)).toEqual([])
    })
  })

  it('names the file, line, link and reason, and leaves out what an entry lacks', () => {
    expect(describeBrokenLink({ file: 'guide/start.md', line: 1, target: '/guide/nope' })).toBe('guide/start.md:1 -> /guide/nope')
    expect(describeBrokenLink({ file: 'config/docs.ts', line: 10, target: '/guide/gone', reason: 'no page' })).toBe('config/docs.ts:10 -> /guide/gone: no page')
    expect(describeBrokenLink({ file: 'config/docs.ts', line: 0, target: '', reason: 'could not be loaded: x' })).toBe('config/docs.ts: could not be loaded: x')
  })
})
