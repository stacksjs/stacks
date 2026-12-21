import { afterAll, expect, test } from 'bun:test'
import { installBasicAuth, waitFor } from '@stacksjs/testing/browser'
import { browserStory } from '../src/story-drivers'
import { assembleStoryFilm, describeStoryFailure, portablePath } from '../src/stories'
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const roots: string[] = []
afterAll(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }) })
const cli = resolve(import.meta.dir, '../../buddy/src/cli.ts')
async function run(args: string[]) {
  const child = Bun.spawn([process.execPath, '--conditions=development', cli, 'docs:stories', ...args], { stdout: 'pipe', stderr: 'pipe' })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { code, stdout, stderr }
}

test('Buddy uses WebCodecs to record a browser journey, publish each scene, and detect changed evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'story-browser-')); roots.push(root)
  const server = Bun.serve({ port: 0, fetch(request) { return new Response('<html><head><title>Story fixture</title></head><body><main><h1>Cart</h1><button onclick="document.querySelector(\'h1\').textContent=\'Purchased\'">Buy</button><input type="password" value="private-fixture"></main></body></html>', { status: new URL(request.url).pathname === '/unavailable' ? 503 : 200, headers: { 'Content-Type': 'text/html' } }) } })
  try {
    const config = join(root, 'stories.ts')
    const driver = pathToFileURL(resolve(import.meta.dir, '../src/story-drivers.ts')).href
    await Bun.write(config, `import { browserStory } from ${JSON.stringify(driver)}
      export default { outDir: ${JSON.stringify(join(root, 'docs'))}, holdMs: 300, stories: [{ id:'purchase', title:'Purchase', driver:browserStory({baseUrl:${JSON.stringify(server.url.href)},viewport:{width:640,height:480}}), scenes:[
        {id:'cart',title:'Review cart',run:async view=>{await view.expectText('h1','Cart')}},
        {id:'purchased',title:'Order confirmed',run:async view=>{await view.click('button');await view.expectText('h1','Purchased')}}
      ] }] }`)
    const result = await run(['--config', config, '--json'])
    if (result.code) console.error(result.stderr, result.stdout)
    expect(result.code).toBe(0)
    const report = JSON.parse(result.stdout)
    expect(report.results[0].scenes.map((scene: { status: string }) => scene.status)).toEqual(['passed', 'passed'])
    const page = await Bun.file(join(root, 'docs', report.results[0].page.path)).text()
    expect(page).toContain('<video controls')
    expect(page.match(/!\[/g)?.length).toBe(2)
    expect(page).not.toContain('private-fixture')
    const video = join(report.mediaDir, report.results[0].video.path)
    // One copy of each video and picture: published, not left beside the pages.
    expect(await Bun.file(join(root, 'docs', report.results[0].video.path)).exists()).toBe(false)
    expect(report.mediaDir.startsWith('/')).toBe(true)
    const manifest = JSON.parse(await Bun.file(join(root, 'docs', 'manifest.json')).text())
    // This fixture lives outside the project root, so its folders stay absolute.
    expect(manifest.outDir).toBe(report.outDir)
    expect(manifest.mediaDir).toBe(report.mediaDir)
    // ts-videos writes an H.264 MP4 with the captured viewport.
    const bytes = new Uint8Array(await Bun.file(video).arrayBuffer())
    expect(Buffer.from(bytes.subarray(4, 8)).toString()).toBe('ftyp')
    const { Mp4Demuxer } = await import('@ts-videos/mp4')
    const { BufferSource, parseMp4Chapters } = await import('ts-videos')
    const demuxer = new Mp4Demuxer(new BufferSource(bytes))
    const tracks = await demuxer.getTracks()
    const picture = tracks.find(track => track.type === 'video') as { codec: string, width: number, height: number } | undefined
    expect(picture?.codec).toBe('h264')
    expect(picture!.width).toBeGreaterThan(300)
    expect(picture!.height).toBeGreaterThan(200)
    const replay = { id: 'replay', title: 'Einkauf ansehen' }
    const combinedManifest = join(root, 'combined.json')
    await Bun.write(combinedManifest, JSON.stringify({
      ...manifest,
      inventory: [...manifest.inventory, { ...manifest.inventory[0], ...replay }],
      results: [...manifest.results, { ...manifest.results[0], ...replay }],
    }))
    const output = join(root, 'walkthrough.mp4')
    const walkthrough = await assembleStoryFilm([combinedManifest], output)
    expect(walkthrough.chapters.map(chapter => chapter.title)).toEqual(['Purchase', replay.title])
    expect(walkthrough.chapters[1]!.start).toBe(walkthrough.chapters[0]!.end)
    const chapters = parseMp4Chapters(await Bun.file(output).bytes()).chapters
    expect(chapters.map(chapter => chapter.startTime)).toEqual(walkthrough.chapters.map(chapter => chapter.start))
    await expect(assembleStoryFilm([combinedManifest], output)).rejects.toThrow('EEXIST')
    expect((await run(['--config', config, '--check', '--json'])).code).toBe(0)
    expect(await Bun.file(join(report.mediaDir, report.results[0].video.path)).exists()).toBe(true)
    for (const scene of report.results[0].scenes) expect(await Bun.file(join(report.mediaDir, scene.screenshot.path)).exists()).toBe(true)
    const source = await Bun.file(config).text()
    await Bun.write(join(report.mediaDir, report.results[0].scenes[1].screenshot.path), 'changed')
    expect((await run(['--config', config, '--check', '--json'])).code).toBe(1)
    await Bun.write(config, source.replace("await view.click('button');await view.expectText('h1','Purchased')", "await view.goto('/unavailable')"))
    // The log and the story page both say where the story stopped, and why.
    const unavailable = await run(['--config', config])
    expect(unavailable.code).toBe(1)
    expect(unavailable.stdout).toContain('failed purchase (browser) at scene purchased: Story page answered HTTP 503, expected 200')
    const unavailableReport = JSON.parse(await Bun.file(join(root, 'docs', 'manifest.json')).text())
    expect(unavailableReport.results[0].scenes[1]).toMatchObject({ status: 'failed', error: 'Story page answered HTTP 503, expected 200' })
    expect(await Bun.file(join(root, 'docs', unavailableReport.results[0].page.path)).text()).toContain('Stopped: Story page answered HTTP 503, expected 200')
    await Bun.write(config, source.replace("await view.click('button');await view.expectText('h1','Purchased')", "throw new Error('private-fixture')").replace('] }] }', ",{id:'never',title:'Not reached',run(){throw new Error('must not run')}}] }] }"))
    const failed = await run(['--config', config, '--json'])
    expect(failed.code).toBe(1)
    expect(failed.stdout).not.toContain('private-fixture')
    expect(failed.stderr).not.toContain('private-fixture')
    const failedReport = JSON.parse(failed.stdout)
    expect(failedReport.results[0].status).toBe('failed')
    expect(failedReport.results[0].scenes[1].status).toBe('failed')
    expect(failedReport.results[0].scenes[1].screenshot).toBeDefined()
    expect(failedReport.results[0].scenes[2].status).toBe('not-run')
    // What a scene throws itself can carry what it typed: only its kind is told.
    expect(failedReport.results[0].scenes[1].error).toStartWith('the scene threw Error;')
    expect(await Bun.file(join(root, 'docs', failedReport.results[0].page.path)).text()).not.toContain('private-fixture')
    expect((await run(['--config', config, '--check', '--json'])).code).toBe(1)
    await Bun.write(config, source.replace('holdMs: 300', 'holdMs: 0, timeoutMs: 300').replace("await view.expectText('h1','Cart')", 'await new Promise(()=>{})'))
    const timedOut = await run(['--config', config, '--json'])
    expect(timedOut.code).toBe(1)
    expect(JSON.parse(timedOut.stdout).results[0].status).toBe('failed')
    expect(JSON.parse(timedOut.stdout).results[0].scenes[0].error).toBe('Story scene timed out after 300ms')
  }
  finally { server.stop(true) }
}, 120000)

test('a story failure is described only when the framework built its message', async () => {
  const timeout = await waitFor(() => false, 1, { label: 'the dish to open' }).catch((error: unknown) => error)
  expect(describeStoryFailure(timeout)).toBe('Timed out after 1ms waiting for the dish to open')
  const typed = describeStoryFailure(new TypeError('hunter2 is not a function'))
  expect(typed).toStartWith('the scene threw TypeError;')
  expect(typed).not.toContain('hunter2')
  expect(describeStoryFailure('hunter2')).not.toContain('hunter2')
})

test('a gated story authenticates and keeps field masks under a strict style policy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'story-basic-auth-'))
  roots.push(root)
  const authorization = 'Basic ' + btoa('reader:story-fixture')
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (request.headers.get('Authorization') !== authorization)
        return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Story"' } })
      if (new URL(request.url).pathname === '/favicon.ico')
        return new Response(null, { status: 204 })
      return new Response('<!doctype html><main><h1>Private preview</h1><input type="password" value="fixture"><input type="email" value="demo@example.test"><mark>Private note</mark></main>', {
        headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'self'; style-src 'self'" },
      })
    },
  })
  try {
    const driver = browserStory({
      baseUrl: server.url.href,
      masks: ['input[type="email"]', 'mark'],
      async beforeNavigate(cdp) {
        await installBasicAuth(cdp, server.url.origin, 'reader', 'story-fixture')
      },
      async prepare({ cdp }) {
        expect(await cdp.evaluate('location.origin')).toBe(server.url.origin)
        const fields = await cdp.evaluate(`Array.from(document.querySelectorAll('input'), input => {
          const style = getComputedStyle(input)
          return { opacity: style.opacity, fill: style.webkitTextFillColor, border: parseFloat(style.borderTopWidth) > 0 }
        })`)
        expect(fields).toEqual(Array(2).fill({ opacity: '1', fill: 'rgba(0, 0, 0, 0)', border: true }))
        expect(await cdp.evaluate("getComputedStyle(document.querySelector('mark')).opacity")).toBe('0')
        await cdp.evaluate("localStorage.setItem('prepared', 'yes')")
      },
    })
    const recording = await driver.open({ videoPath: join(root, 'preview.mp4'), fps: 10, signal: AbortSignal.timeout(30_000) })
    try {
      await recording.context.expectText('h1', 'Private preview')
      expect(await recording.context.cdp.evaluate("localStorage.getItem('prepared')")).toBe('yes')
      await recording.finish()
      expect(await Bun.file(join(root, 'preview.mp4')).size).toBeGreaterThan(100)
    }
    finally { await recording.close() }
  }
  finally { server.stop(true) }
}, 45_000)

test('Buddy lists browser and native scenes without starting devices or executing story code', async () => {
  const root = await mkdtemp(join(tmpdir(), 'story-cli-')); roots.push(root)
  const config = join(root, 'stories.ts')
  await Bun.write(config, `export default { stories: [
    { id: 'checkout', title: 'Checkout', driver: { platform: 'browser', open() { throw new Error('must not open') } }, scenes: [{ id: 'cart', title: 'Review cart', run() { throw new Error('must not run') } }] },
    { id: 'native', title: 'Native checkout', driver: { platform: 'ios', open() { throw new Error('must not open') } }, scenes: [{ id: 'done', title: 'Purchase confirmed', run() {} }] }
  ] }`)
  const result = await run(['--config', config, '--list', '--json'])
  expect(result.code).toBe(0)
  const report = JSON.parse(result.stdout)
  expect(report.inventory.map((story: { id: string }) => story.id)).toEqual(['checkout', 'native'])
  expect(report.inventory[1].platform).toBe('ios')
  expect(report.inventory[0].scenes[0].id).toBe('cart')
  expect((await run(['--config', config, '--only', 'missing', '--list'])).code).toBe(1)
  const out = join(root, 'handwritten')
  await mkdir(out)
  await Bun.write(join(out, 'index.md'), '# My documentation\n')
  expect((await run(['--config', config, '--out', out])).code).toBe(1)
  expect(await Bun.file(join(out, 'index.md')).text()).toBe('# My documentation\n')
  const linked = join(root, 'linked')
  await symlink(out, linked)
  expect((await run(['--config', config, '--out', linked])).code).toBe(1)
})

test('--only fails only for the stories it selected; a full run stays strict (stacksjs/stacks#3631)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'story-only-')); roots.push(root)
  const config = join(root, 'stories.ts')
  // A driver that needs no browser: a PNG signature for each scene, a file for the video.
  await Bun.write(config, `const driver = { platform: 'browser', async open({ videoPath }) { return {
      context: {},
      screenshot: async () => new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0]),
      finish: async () => { await Bun.write(videoPath, 'video') },
      close: async () => {},
    } } }
    export default { outDir: ${JSON.stringify(join(root, 'docs'))}, publishDir: false, holdMs: 0, stories: [
      { id: 'customer', title: 'Customer', driver, scenes: [{ id: 'browse', title: 'Browse', run() {} }, { id: 'tip', title: 'Tip', run() {} }] },
      { id: 'broken', title: 'Broken', driver, scenes: [{ id: 'fails', title: 'Fails', run() { throw new Error('fixture failure') } }] },
    ] }`)

  const customer = await run(['--config', config, '--only', 'customer', '--json'])
  if (customer.code) console.error(customer.stderr, customer.stdout)
  const statuses = Object.fromEntries(JSON.parse(customer.stdout).results.map((result: { id: string, status: string }) => [result.id, result.status]))
  expect(statuses).toEqual({ customer: 'passed', broken: 'not-run' })
  expect(customer.code).toBe(0)

  // A selected story that fails still fails the run, with or without others beside it.
  expect((await run(['--config', config, '--only', 'broken', '--json'])).code).toBe(1)
  expect((await run(['--config', config, '--only', 'customer,broken', '--json'])).code).toBe(1)
  // Without --only every configured story must pass.
  expect((await run(['--config', config, '--json'])).code).toBe(1)
})

test('the manifest names folders inside the project relative to it, and others in full', () => {
  expect(portablePath('/work/app', '/work/app/docs/stories')).toBe('docs/stories')
  expect(portablePath('/work/app', '/work/app/docs/public/stories')).toBe('docs/public/stories')
  expect(portablePath('/work/app', '/tmp/stories')).toBe('/tmp/stories')
  expect(portablePath('/work/app', '/work/app-other/stories')).toBe('/work/app-other/stories')
})
