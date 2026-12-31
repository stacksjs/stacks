/**
 * Internal documentation link checker (stacksjs/stacks#2056).
 *
 * Docs links to other docs pages drift silently when a page is renamed or moved.
 * This walks `docs/**` and verifies every internal markdown link resolves to a
 * real target (handling VitePress clean-URL and `index.md` conventions), so CI
 * can reject a broken cross-reference. External links and mail/tel are
 * intentionally left alone.
 *
 * A page that exists is not enough either (stacksjs/stacks#3658): a link's
 * `#anchor` has to be an id its page renders, and the sidebar and nav in
 * `config/docs.ts` are links too. Neither was read before, so renaming a
 * heading, or moving a page the sidebar names, shipped with CI green.
 *
 * With one exception, which is not really an exception: a link to THIS repo's
 * own GitHub blob/tree URL is an internal link wearing an external costume. It
 * resolves against the working tree with no network call, and it goes stale in
 * exactly the way this checker exists to catch — when a file moves.
 *
 * That is not hypothetical. `docs/bootcamp/desktop.md` linked to
 * `github.com/stacksjs/stacks/blob/main/protocol/evidence/desktop-support.json`
 * as the evidence behind its support-status claims, long after the protocol
 * evidence moved to the stacksjs/protocol repository. Both links 404'd, and a
 * dead evidence link under a claim about what is supported is worse than no
 * link at all.
 *
 * Usage: `bun storage/framework/core/buddy/src/commands/docs/links.ts [--check]`
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isInsideRoot, looksLikeFrameworkRepo } from './framework-repo'

const root = resolve(import.meta.dir, '../../../../../../..')
const docsDir = resolve(root, 'docs')

export interface BrokenDocLink {
  file: string
  /** 1-based; 0 when the problem is the file itself. */
  line: number
  target: string
  /** Why it is broken, when that is not simply a missing page. */
  reason?: string
}

const INLINE_LINK = /\[[^\]]*\]\(([^)]+)\)/g

/**
 * Resolve which repository and `docs/` directory `docs:links` should inspect.
 *
 * Inside the Stacks framework repository, keep anchoring at the framework root
 * even from nested subdirectories. In any consumer application, inspect that
 * application's own `./docs` directory instead of refusing to run.
 */
export function resolveDocsTarget(cwd: string = process.cwd()): { repoRoot: string, docsRoot: string } {
  if (looksLikeFrameworkRepo(root) && isInsideRoot(root, cwd))
    return { repoRoot: root, docsRoot: resolve(root, 'docs') }

  const repoRoot = resolve(cwd)
  return { repoRoot, docsRoot: resolve(repoRoot, 'docs') }
}

/**
 * Detect `owner/repo` from a project's `package.json` `repository` field so
 * GitHub blob/tree/raw links pointing back at the current repository are
 * verified against its own git tree.
 */
export function detectGitHubRepoSlug(repoRoot: string = root): string | null {
  const pkgPath = resolve(repoRoot, 'package.json')
  if (!existsSync(pkgPath))
    return null

  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { repository?: string | { url?: string } }
    const raw = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
    if (!raw)
      return null

    const match = raw.match(/github\.com[:/]([^/]+\/[^/#?]+?)(?:\.git)?$/i)
    return match ? match[1]! : null
  }
  catch {
    return null
  }
}

/**
 * A path inside this repository, for a GitHub URL that points back at it.
 *
 * Returns null for any other URL — a link to another repository or another
 * site is genuinely external and stays out of scope.
 */
export function selfRepoPath(target: string, repoSlug: string | null = 'stacksjs/stacks'): string | null {
  if (!repoSlug)
    return null

  const escaped = repoSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = target.match(new RegExp(`^https:\\/\\/github\\.com\\/${escaped}\\/(?:blob|tree|raw)\\/[^/]+\\/(.+)$`, 'i'))
  if (!match)
    return null

  // Drop a line anchor (`#L12`) or query, neither of which is part of the path.
  return match[1]!.split('#')[0]!.split('?')[0]!
}

/**
 * Paths git tracks, memoised per repository root.
 *
 * Tracked rather than merely present on disk, because the URL is a link to
 * GitHub: a file only someone's working tree has does not exist at that URL for
 * anyone else. Checking `existsSync` instead makes the result depend on whose
 * machine runs it — which this check got wrong on its first CI run. A docs page
 * linked to a `.DS_Store` inside a skill directory; macOS creates that file, so
 * it resolved locally and 404'd for every reader, and CI was the first thing to
 * say so.
 *
 * Falls back to the filesystem when git is unavailable (a tarball, a vendored
 * copy), where a working-tree check is the best answer available.
 */
const trackedByRoot = new Map<string, Set<string>>()

function trackedFiles(repoRoot: string = root): Set<string> {
  const cached = trackedByRoot.get(repoRoot)
  if (cached)
    return cached

  try {
    const listing = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    const files = new Set(listing.split('\0').filter(Boolean))
    trackedByRoot.set(repoRoot, files)
    return files
  }
  catch {
    // No git (a tarball, a vendored copy). A working-tree check is the best
    // answer available, and `isTrackedPath`'s prefix scan is skipped because
    // `has` already answers for a directory here.
    return {
      has: (path: string) => existsSync(resolve(repoRoot, path)),
      [Symbol.iterator]: function* () {},
    } as unknown as Set<string>
  }
}

/**
 * Does this file exist, matching case at EVERY segment?
 *
 * `existsSync` answers from the filesystem, and macOS's is case-insensitive by
 * default — so a docs link to `/Basics/components` resolves against
 * `docs/basics/components.md` on the author's machine and 404s on the deployed
 * site, whose filesystem is not.
 *
 * Every segment, not just the filename: checking only the last one still lets
 * `/Basics/components` through, because `readdirSync('docs/Basics')` happily
 * lists `docs/basics` on a case-insensitive volume. Walking from the root is
 * the only version that actually answers the question. (Measured — the
 * last-segment-only version passed this exact case.)
 */
const listings = new Map<string, Set<string>>()

function entriesOf(dir: string): Set<string> {
  let entries = listings.get(dir)

  if (!entries) {
    entries = existsSync(dir) ? new Set(readdirSync(dir)) : new Set()
    listings.set(dir, entries)
  }

  return entries
}

export function isFileCaseExact(path: string, from: string = root): boolean {
  const relativePath = relative(from, path)

  // Outside the tree we walk (shouldn't happen for docs links) — fall back.
  if (relativePath.split(sep)[0] === '..' || isAbsolute(relativePath))
    return existsSync(path) && statSync(path).isFile()

  let dir = from

  for (const segment of relativePath.split(sep)) {
    if (!entriesOf(dir).has(segment))
      return false

    dir = join(dir, segment)
  }

  return statSync(path).isFile()
}

/**
 * Is this path tracked, as a file or as a directory?
 *
 * `git ls-files` lists files, so a `/tree/` link to a directory needs the
 * prefix test — those links are legitimate and several docs pages use them to
 * point at a whole skills folder.
 */
export function isTrackedPath(path: string, files: Set<string> = trackedFiles()): boolean {
  if (files.has(path))
    return true

  const asDirectory = `${path.replace(/\/+$/, '')}/`

  for (const tracked of files) {
    if (tracked.startsWith(asDirectory))
      return true
  }

  return false
}

/** True for links this checker deliberately does not resolve on disk. */
export function isSkippableLink(target: string): boolean {
  return (
    target === ''
    || target.startsWith('#') // same-page anchor
    || /^[a-z][\w+.-]*:/i.test(target) // http:, https:, mailto:, tel:, data:, etc.
    || target.startsWith('//') // protocol-relative
    || target.startsWith('{{') // template interpolation
    || target.includes('<') // contains markup/placeholder
  )
}

/** Extract inline-link targets with 1-based line numbers, skipping code. */
export function extractLinks(content: string): Array<{ target: string, line: number }> {
  const out: Array<{ target: string, line: number }> = []
  // Blank out HTML comments (a commented-out `![](img)` is not a live link)
  // while preserving newlines so reported line numbers stay accurate.
  const withoutComments = content.replace(/<!--[\s\S]*?-->/g, match => match.replace(/[^\n]/g, ' '))
  const lines = withoutComments.split('\n')
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!
    const fenceMatch = raw.match(/^\s*(`{3,}|~{3,})(.*)$/)

    if (fenceMatch) {
      const marker = fenceMatch[1]!
      const ch = marker[0] as '`' | '~'
      const trailing = fenceMatch[2]!.trim()

      if (fenceChar === null) {
        fenceChar = ch
        fenceLen = marker.length
        continue
      }

      if (ch === fenceChar && marker.length >= fenceLen && trailing === '') {
        fenceChar = null
        fenceLen = 0
        continue
      }
    }

    if (fenceChar !== null)
      continue

    // Drop inline code spans (including multi-backtick spans) so `[x](y)` inside backticks isn't treated as a link.
    const line = raw.replace(/(`+)[\s\S]*?\1/g, '')

    for (const match of line.matchAll(INLINE_LINK)) {
      let target = match[1]!.trim()
      // Strip an optional link title: [text](/path "Title").
      const space = target.search(/\s/)
      if (space !== -1)
        target = target.slice(0, space)
      out.push({ target, line: index + 1 })
    }
  }

  return out
}

/**
 * Candidates under a single root, for a link the site serves from markdown
 * (`.md` / `index.md` clean URLs) or as a static file (`.html` / `index.html`).
 */
function candidatesUnder(base: string, clean: string, staticRoot: boolean): string[] {
  const candidates = [base]

  if (!/\.\w+$/.test(clean)) {
    candidates.push(...(staticRoot
      ? [`${base}.html`, join(base, 'index.html')]
      : [`${base}.md`, join(base, 'index.md')]))
  }
  else if (clean.endsWith('.html') && !staticRoot) {
    candidates.push(base.replace(/\.html$/, '.md'), join(base.replace(/\.html$/, ''), 'index.md'))
  }

  return candidates
}

/**
 * On-disk paths a link could legitimately resolve to. Absolute (`/x`) links are
 * rooted at `docsRoot`; relative links at the file's directory. Extensionless
 * links also try `.md` and `index.md` (VitePress clean URLs), and `.html` links
 * try their `.md` source.
 *
 * An absolute link is ALSO rooted at `docs/public`, because that is the second
 * place the built site serves from: BunPress renders the markdown under `docs/`
 * into pages and copies everything in `docs/public` to the site root, so
 * `/diagrams/x/light.png` is `docs/public/diagrams/x/light.png` and the clean
 * URL `/diagrams/x` is that directory's `index.html`. Resolving only against
 * `docsRoot` called every link to a static asset broken — and, worse, passed a
 * link to a page-shaped file sitting outside `public/`, which exists on disk
 * and is never published at all. This checker reported the runtime architecture
 * diagram as fine for as long as it lived in `docs/diagrams/`, which no reader
 * could open.
 */
export function resolveCandidates(target: string, fileDir: string, docsRoot: string): string[] {
  const clean = target.split('#')[0]!.split('?')[0]!
  if (!clean)
    return []

  if (!clean.startsWith('/')) {
    const resolved = resolve(fileDir, clean)
    const candidates = candidatesUnder(resolved, clean, false)

    // Relative links to static assets (e.g. story screenshots/videos moved to
    // `docs/public/stories/...`) are served from the site root alongside the
    // rendered markdown page, so check `docs/public` too when the target has a
    // non-markdown file extension inside `docsRoot`.
    if (/\.\w+$/.test(clean) && !clean.endsWith('.md')) {
      const rel = relative(docsRoot, resolved)
      if (rel && rel.split(sep)[0] !== '..' && !isAbsolute(rel) && rel !== 'public' && !rel.startsWith(`public${sep}`))
        candidates.push(...candidatesUnder(join(docsRoot, 'public', rel), clean, true))
    }

    return candidates
  }

  return [
    ...candidatesUnder(join(docsRoot, clean.slice(1)), clean, false),
    ...candidatesUnder(join(docsRoot, 'public', clean.slice(1)), clean, true),
  ]
}

function walkMarkdown(dir: string): string[] {
  const files: string[] = []

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)

    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.'))
        continue

      files.push(...walkMarkdown(full))
    }
    else if (entry.name.endsWith('.md')) {
      files.push(full)
    }
  }

  return files
}

export function checkDocsLinks(docsRoot: string = docsDir, repoRoot: string = dirname(docsRoot)): BrokenDocLink[] {
  const broken: BrokenDocLink[] = []
  const repoSlug = detectGitHubRepoSlug(repoRoot) ?? (looksLikeFrameworkRepo(repoRoot) ? 'stacksjs/stacks' : null)

  for (const file of walkMarkdown(docsRoot)) {
    const content = readFileSync(file, 'utf8')

    for (const { target, line } of extractLinks(content)) {
      // A GitHub URL pointing back at this repo is checked against what git
      // TRACKS, before the external-link skip below sends it on its way.
      const selfPath = selfRepoPath(target, repoSlug)

      if (selfPath !== null) {
        if (!isTrackedPath(selfPath, trackedFiles(repoRoot)))
          broken.push({ file: relative(docsRoot, file), line, target })
        continue
      }

      if (isSkippableLink(target))
        continue

      const candidates = resolveCandidates(target, dirname(file), docsRoot)
      if (candidates.length === 0)
        continue

      const resolvedOk = candidates.some(candidate => isFileCaseExact(candidate, repoRoot))
      if (!resolvedOk)
        broken.push({ file: relative(docsRoot, file), line, target })
    }
  }

  return broken
}

/** One line of the report: where, which link, and why when it is not a missing page. */
export function describeBrokenLink(link: BrokenDocLink): string {
  const where = link.line ? `${link.file}:${link.line}` : link.file
  const target = link.target ? ` -> ${link.target}` : ''
  const reason = link.reason ? `: ${link.reason}` : ''
  return `${where}${target}${reason}`
}

/**
 * The markdown page a link's `#anchor` points into, and the anchor, decoded.
 *
 * Null when there is nothing to check: no anchor, a link off the site, a static
 * file (`docs/public` is served as it is, not rendered from markdown), or a
 * page that does not exist, which `checkDocsLinks` reports on its own.
 */
export function anchorTarget(target: string, fromFile: string, docsRoot: string, repoRoot: string): { page: string, anchor: string } | null {
  const hash = target.indexOf('#')
  if (hash === -1)
    return null

  const raw = target.slice(hash + 1)
  let anchor = raw

  try {
    anchor = decodeURIComponent(raw)
  }
  catch {
    // A stray `%` is not an escape; compare the anchor as it is written.
  }

  if (!anchor)
    return null

  if (hash === 0)
    return { page: fromFile, anchor }

  if (isSkippableLink(target))
    return null

  const page = resolveCandidates(target, dirname(fromFile), docsRoot)
    .find(candidate => candidate.endsWith('.md') && isFileCaseExact(candidate, repoRoot))

  return page ? { page, anchor } : null
}

/**
 * Every id a reader's browser can scroll to on a page: each `id`, and the
 * `name` of an `<a>`, in the HTML BunPress renders from the markdown.
 *
 * Rendered rather than derived from the heading text, because BunPress's own
 * TOC extractor is not a stand-in for the page. It counts a heading inside a
 * code fence, ignores a `{#custom}` id, and turns `## Tokens & sessions` into
 * `tokens-sessions` while the page renders `id="tokens-amp-sessions"`.
 */
export async function renderedAnchors(markdown: string, docsRoot: string): Promise<Set<string>> {
  const { markdownToHtml } = await import('@stacksjs/bunpress')
  const { html } = await markdownToHtml(markdown, docsRoot)

  const anchors = new Set<string>()
  for (const match of html.matchAll(/\sid=(?:"([^"]+)"|'([^']+)')/g))
    anchors.add((match[1] ?? match[2])!)
  for (const match of html.matchAll(/<a\b[^>]*\sname=(?:"([^"]+)"|'([^']+)')/g))
    anchors.add((match[1] ?? match[2])!)

  return anchors
}

interface AnchoredLink {
  file: string
  line: number
  target: string
  anchor: string
}

function byFileAndLine(a: BrokenDocLink, b: BrokenDocLink): number {
  return a.file.localeCompare(b.file) || a.line - b.line
}

/** Render each page once, and report the links whose anchor it does not have. */
async function missingAnchors(byPage: Map<string, AnchoredLink[]>, docsRoot: string): Promise<BrokenDocLink[]> {
  const broken: BrokenDocLink[] = []

  for (const [page, links] of byPage) {
    const anchors = await renderedAnchors(readFileSync(page, 'utf8'), docsRoot)

    for (const link of links) {
      if (!anchors.has(link.anchor))
        broken.push({ file: link.file, line: link.line, target: link.target, reason: 'no such anchor on that page' })
    }
  }

  return broken
}

function remember(byPage: Map<string, AnchoredLink[]>, page: string, link: AnchoredLink): void {
  const links = byPage.get(page) ?? []
  links.push(link)
  byPage.set(page, links)
}

/**
 * Links whose `#anchor` is not an id their page renders, same-page links
 * included. Only the pages some anchored link points at are rendered, once
 * each, which keeps the whole tree under a second.
 */
export async function checkDocsAnchors(docsRoot: string = docsDir, repoRoot: string = dirname(docsRoot)): Promise<BrokenDocLink[]> {
  const byPage = new Map<string, AnchoredLink[]>()

  for (const file of walkMarkdown(docsRoot)) {
    for (const { target, line } of extractLinks(readFileSync(file, 'utf8'))) {
      const resolved = anchorTarget(target, file, docsRoot, repoRoot)
      if (resolved)
        remember(byPage, resolved.page, { file: relative(docsRoot, file), line, target, anchor: resolved.anchor })
    }
  }

  return (await missingAnchors(byPage, docsRoot)).sort(byFileAndLine)
}

/**
 * Every `link` under a BunPress config's sidebar and nav, wherever the config
 * keeps them: at the top level, under `themeConfig`, or under `markdown`. Nested
 * groups and a dropdown's footer link are included.
 */
export function navigationLinks(config: unknown): string[] {
  const links: string[] = []
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node)
        visit(item)
      return
    }

    if (!node || typeof node !== 'object')
      return

    const entry = node as Record<string, unknown>
    if (typeof entry.link === 'string')
      links.push(entry.link)
    for (const value of Object.values(entry))
      visit(value)
  }

  const top = (config ?? {}) as Record<string, unknown>

  for (const holder of [top, top.themeConfig, top.markdown]) {
    if (!holder || typeof holder !== 'object')
      continue

    const section = holder as Record<string, unknown>
    visit(section.sidebar)
    visit(section.nav)
  }

  return links
}

/**
 * Sidebar and nav links in `config/docs.ts` that lead to no page, or to an
 * anchor the page does not render. Each is reported at its line in the config.
 *
 * A config that exists and does not load is reported rather than skipped: a
 * check that silently did not run reads exactly like one that passed.
 */
export async function checkSidebarLinks(docsRoot: string = docsDir, repoRoot: string = dirname(docsRoot)): Promise<BrokenDocLink[]> {
  const configPath = resolve(repoRoot, 'config/docs.ts')
  if (!existsSync(configPath))
    return []

  const file = relative(repoRoot, configPath)
  let config: unknown

  try {
    config = (await import(configPath)).default
  }
  catch (error) {
    return [{ file, line: 0, target: '', reason: `could not be loaded: ${error instanceof Error ? error.message : String(error)}` }]
  }

  const source = readFileSync(configPath, 'utf8').split('\n')
  const lineOf = (link: string): number =>
    source.findIndex(text => [`'${link}'`, `"${link}"`, `\`${link}\``].some(quoted => text.includes(quoted))) + 1

  const repoSlug = detectGitHubRepoSlug(repoRoot) ?? (looksLikeFrameworkRepo(repoRoot) ? 'stacksjs/stacks' : null)
  // A config link has no page of its own; it resolves the way it would from the docs root.
  const fromDocsRoot = join(docsRoot, 'index.md')
  const broken: BrokenDocLink[] = []
  const byPage = new Map<string, AnchoredLink[]>()

  for (const link of new Set(navigationLinks(config))) {
    const line = lineOf(link)
    const selfPath = selfRepoPath(link, repoSlug)

    if (selfPath !== null) {
      if (!isTrackedPath(selfPath, trackedFiles(repoRoot)))
        broken.push({ file, line, target: link, reason: 'not in this repository' })
      continue
    }

    if (isSkippableLink(link))
      continue

    const candidates = resolveCandidates(link, docsRoot, docsRoot)

    if (candidates.length > 0 && !candidates.some(candidate => isFileCaseExact(candidate, repoRoot))) {
      broken.push({ file, line, target: link, reason: 'no page' })
      continue
    }

    const resolved = anchorTarget(link, fromDocsRoot, docsRoot, repoRoot)
    if (resolved)
      remember(byPage, resolved.page, { file, line, target: link, anchor: resolved.anchor })
  }

  broken.push(...await missingAnchors(byPage, docsRoot))
  return broken.sort(byFileAndLine)
}

export async function run(): Promise<void> {
  const { repoRoot, docsRoot } = resolveDocsTarget(process.cwd())

  if (!existsSync(docsRoot)) {
    console.error(`✗ Documentation directory not found: ${docsRoot}`)
    if (process.argv.includes('--check'))
      process.exit(1)
    return
  }

  const broken = [
    ...checkDocsLinks(docsRoot, repoRoot),
    ...await checkDocsAnchors(docsRoot, repoRoot),
    ...await checkSidebarLinks(docsRoot, repoRoot),
  ]

  if (broken.length === 0) {
    console.log('✓ All internal documentation links resolve, anchors and the sidebar included.')
  }
  else {
    console.error(`✗ ${broken.length} broken internal documentation link(s):`)
    for (const link of broken)
      console.error(`  ${describeBrokenLink(link)}`)
    if (process.argv.includes('--check'))
      process.exit(1)
  }
}

if (import.meta.main)
  await run()
