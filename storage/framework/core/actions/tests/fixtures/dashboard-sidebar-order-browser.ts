import { expect } from 'bun:test'
import { click, launch, navigate, waitFor } from '../../../testing/src/browser'

export async function verifySidebarOrdering(origin: string): Promise<void> {
  const browser = await launch({ viewport: { width: 1280, height: 900 } })
  const { cdp } = browser
  const missingAssets = new Set<string>()
  const pane = '[data-stx-sidebar]'
  const modelsId = 'models'
  const modelsRow = `${pane} [data-item-id="${modelsId}"]`
  const item = (id: string) => `${pane} [data-item-id="${id}"] > [data-sidebar-order-handle="item"]`
  const section = (id: string) => `${pane} [data-section-id="${id}"] > [data-sidebar-order-handle="section"]`
  const order = () => cdp.evaluate<string[]>(`[...document.querySelectorAll('${pane} [data-section-id="app-nav-0"] [data-sidebar-row]')].map(row => row.dataset.itemId)`)
  const saved = () => fetch(`${origin}/api/dashboard/sidebar-order`).then(response => response.json())
  const expand = async (row: string) => {
    const expanded = () => cdp.evaluate<boolean>(`Boolean(document.querySelector('${row}[data-expanded="true"]'))`)
    if (!await expanded())
      await click(cdp, `${row} [data-sidebar-disclosure]`)
    await waitFor(expanded, 12_000, { label: 'the expanded sidebar group' })
  }
  const startReordering = async () => {
    await click(cdp, { selector: '[data-sidebar-order-controls] button', text: 'Reorder sidebar' })
    await waitFor(() => cdp.evaluate(`document.querySelector('[data-sidebar-order-editing="true"] .dashboard-sidebar-order-mode')?.textContent.trim() === 'Done reordering'`))
  }
  let edgeDiagnostics: unknown
  try {
    await cdp.send('Network.enable')
    cdp.on('Network.responseReceived', ({ response }) => {
      if (response.status === 404)
        missingAssets.add(response.url)
    })
    await navigate(cdp, `${origin}/order-test`)
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${item('alpha')}:not(:disabled)'))`), 15_000, { label: 'hydrated drag grips' })
    expect(await cdp.evaluate(`getComputedStyle(document.querySelector('${item('alpha')} span')).maskImage`)).not.toBe('none')
    expect(await cdp.evaluate(`(() => {
      const label = document.querySelector('[data-dashboard-top-bar] a[href="/github-issues"] span:not([aria-hidden])');
      return label?.getClientRects().length ? label.textContent.trim() : null;
    })()`)).toBe('GitHub Issues')
    expect(await cdp.evaluate(`document.querySelectorAll('${pane} [data-label="All Models"]').length`)).toBe(1)
    expect(await cdp.evaluate(`Boolean(document.querySelector('${pane} [data-item-id="models-more"]'))`)).toBe(false)
    await expand(modelsRow)
    expect(await cdp.evaluate('location.pathname')).toBe('/order-test')
    await click(cdp, `${modelsRow} [href="/models"]`)
    await waitFor(() => cdp.evaluate('location.pathname === "/models"'))
    await navigate(cdp, `${origin}/order-test`)
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${item('alpha')}:not(:disabled)'))`))
    await click(cdp, { selector: '[data-sidebar-order-controls] button', text: 'Reset order' })
    await waitFor(() => cdp.evaluate(`document.querySelector('[data-sidebar-order-controls] [role="status"]')?.textContent.includes('saved')`))
    expect(await order()).toEqual(['alpha', 'beta', 'gamma'])
    await startReordering()
    await click(cdp, item('alpha'))
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', windowsVirtualKeyCode: 40 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', windowsVirtualKeyCode: 40 })
    await waitFor(async () => (await saved()).order.items['["app-nav-0"]']?.[0] === 'beta')
    expect(await order()).toEqual(['beta', 'alpha', 'gamma'])
    expect(await cdp.evaluate('location.pathname')).toBe('/order-test')
    expect(await cdp.evaluate(`document.activeElement?.getAttribute('aria-label')`)).toBe('Reorder Alpha')

    // Native pointer input, rather than a dispatched drop event, qualifies dragging.
    const points = await cdp.evaluate<any>(`(() => {
      const from = document.querySelector('${item('gamma')}'); from.scrollIntoView({ block: 'center' });
      const to = document.querySelector('${item('beta')}');
      const a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
      return { from: { x: a.x + a.width / 2, y: a.y + a.height / 2 }, to: { x: b.x + b.width / 2, y: b.y + 2 } };
    })()`)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...points.from, button: 'left', clickCount: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...points.to, button: 'left', buttons: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...points.to, button: 'left', clickCount: 1 })
    await waitFor(async () => (await saved()).order.items['["app-nav-0"]']?.[0] === 'gamma')
    expect(await order()).toEqual(['gamma', 'beta', 'alpha'])

    // Moving a section uses the same pointer contract and carries all its descendants.
    const sectionPoints = await cdp.evaluate<any>(`(() => {
      const from = document.querySelector('${section('app-nav-0')}'), to = document.querySelector('${section('top')}');
      const a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
      return { from: { x: a.x + a.width / 2, y: a.y + a.height / 2 }, to: { x: b.x + b.width / 2, y: b.y + 1 } };
    })()`)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...sectionPoints.from, button: 'left', clickCount: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...sectionPoints.to, button: 'left', buttons: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...sectionPoints.to, button: 'left', clickCount: 1 })
    await waitFor(async () => (await saved()).order.sections[0] === 'app-nav-0')

    await click(cdp, section('app-nav-0'))
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', windowsVirtualKeyCode: 40 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', windowsVirtualKeyCode: 40 })
    await waitFor(async () => (await saved()).order.sections[0] === 'top')
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', windowsVirtualKeyCode: 38 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', windowsVirtualKeyCode: 38 })
    await waitFor(async () => (await saved()).order.sections[0] === 'app-nav-0')
    await navigate(cdp, `${origin}/order-test`)
    await waitFor(async () => (await order())[0] === 'gamma')
    expect(await cdp.evaluate(`document.querySelector('${pane} [data-sidebar-section]')?.getAttribute('data-section-id')`)).toBe('app-nav-0')

    const fresh = await launch({ viewport: { width: 1280, height: 900 } })
    try {
      await navigate(fresh.cdp, `${origin}/order-test`)
      await waitFor(() => fresh.cdp.evaluate(`document.querySelector('${pane} [data-section-id="app-nav-0"] [data-sidebar-row]')?.getAttribute('data-item-id') === 'gamma'`))
    }
    finally { await fresh.close() }

    await startReordering()
    await expand(modelsRow)
    const modelFamilyId = 'data-models-runtime'
    const modelFamilyRow = `${pane} [data-item-id="${modelFamilyId}"]`
    await expand(modelFamilyRow)
    const parents = `${modelsId}/${modelFamilyId}`
    const nested = await waitFor(async () => {
      const rows = await cdp.evaluate<string[]>(`[...document.querySelectorAll('${pane} [data-parents="${parents}"]')].map(row => row.dataset.itemId)`)
      return rows.length >= 2 ? rows : null
    }, 12_000, { label: 'the expanded model sidebar rows' })
    await click(cdp, item(nested[0]!))
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', windowsVirtualKeyCode: 40 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', windowsVirtualKeyCode: 40 })
    await waitFor(async () => (await saved()).order.items[JSON.stringify(['data', modelsId, modelFamilyId])]?.[0] === nested[1])
    expect(await cdp.evaluate(`document.querySelector('${pane} [data-item-id="${nested[0]}"]')?.getAttribute('data-parents')`)).toBe(parents)
    // A tall section must scroll past its own descendants while a drag is
    // held at the viewport edge, including when the pointer stays still.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 320, deviceScaleFactor: 1, mobile: false })
    const edge = await cdp.evaluate<any>(`(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const handle = document.querySelector('${section('data')}'); handle.scrollIntoView({ block: 'center' });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const scroll = document.querySelector('${pane} [data-sidebar-scroll]');
      const a = handle.getBoundingClientRect(), b = scroll.getBoundingClientRect();
      const x = a.x + a.width / 2, y = b.bottom - 8;
      return { from: { x, y: a.y + a.height / 2 }, to: { x, y }, before: scroll.scrollTop, remaining: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop, target: document.elementFromPoint(x, y)?.closest('[data-sidebar-section]')?.dataset.sectionId };
    })()`)
    edgeDiagnostics = edge
    expect(edge.target).toBe('data')
    expect(edge.remaining).toBeGreaterThan(48)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...edge.from, button: 'left', clickCount: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...edge.to, button: 'left', buttons: 1 })
    await waitFor(() => cdp.evaluate(`document.querySelector('${pane} [data-sidebar-scroll]').scrollTop > ${edge.before + 48}`), 2000, { label: 'continuous drag edge scrolling' })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...edge.to, button: 'left', clickCount: 1 })
    const stoppedAt = await cdp.evaluate<number>(`document.querySelector('${pane} [data-sidebar-scroll]').scrollTop`)
    await Bun.sleep(80)
    expect(await cdp.evaluate(`document.querySelector('${pane} [data-sidebar-scroll]').scrollTop`)).toBe(stoppedAt)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await click(cdp, `${modelsRow} [data-sidebar-disclosure]`)
    expect(await cdp.evaluate(`document.querySelector('${pane} [data-item-id="${nested[0]}"]')?.hasAttribute('data-collapsed')`)).toBe(true)

    // A rejected save restores the acknowledged order and tells the operator.
    const remove = await cdp.intercept([{ urlPattern: '*/api/dashboard/sidebar-order' }], async (request, session) => {
      if (request.request.method === 'PUT') await session.send('Fetch.fulfillRequest', { requestId: request.requestId, responseCode: 503, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: btoa('{"message":"Disk unavailable"}') })
      else await session.send('Fetch.continueRequest', { requestId: request.requestId })
    })
    await click(cdp, item('gamma'))
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', windowsVirtualKeyCode: 40 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', windowsVirtualKeyCode: 40 })
    await waitFor(() => cdp.evaluate(`document.querySelector('[data-sidebar-order-controls] [role="status"]')?.textContent.includes('Disk unavailable')`))
    expect(await order()).toEqual(['gamma', 'beta', 'alpha'])
    await remove()
    await click(cdp, { selector: '[data-sidebar-order-controls] button', text: 'Reset order' })
    await waitFor(async () => Object.keys((await saved()).order.items).length === 0)
    expect(await order()).toEqual(['alpha', 'beta', 'gamma'])
    await click(cdp, { selector: '[data-sidebar-order-controls] button', text: 'Done reordering' })
    await waitFor(() => cdp.evaluate(`document.querySelector('[data-sidebar-order-editing="false"] .dashboard-sidebar-order-mode')?.textContent.trim() === 'Reorder sidebar'`))

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 700, deviceScaleFactor: 1, mobile: true })
    await navigate(cdp, `${origin}/order-test`)
    const mobileBar = await waitFor(() => cdp.evaluate<{ width: number, scrollWidth: number, issuesWidth: number, issuesLabel: string | null } | null>(`(() => {
      const bar = document.querySelector('[data-dashboard-mobile-bar]');
      const issues = bar?.querySelector('a[href="/github-issues"]');
      if (!issues?.getClientRects().length) return null;
      return {
        width: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        issuesWidth: issues.getBoundingClientRect().width,
        issuesLabel: issues.getAttribute('aria-label'),
      };
    })()`), 10_000, { label: 'the development workspace actions at 320 px' })
    expect(mobileBar).toEqual({ width: 320, scrollWidth: 320, issuesWidth: 32, issuesLabel: 'GitHub Issues' })
    await click(cdp, 'button[aria-label="Open dashboard navigation"]')
    const mobilePane = '[data-dashboard-mobile-sidebar]'
    const mobileModelsRow = `${mobilePane} [data-item-id="${modelsId}"]`
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${mobileModelsRow} [href="/models"]'))`))
    expect(await cdp.evaluate(`document.querySelectorAll('${mobilePane} [data-label="All Models"]').length`)).toBe(1)
    await expand(mobileModelsRow)
    await click(cdp, `${mobileModelsRow} [href="/models"]`)
    await waitFor(() => cdp.evaluate(`location.pathname === '/models' && !document.querySelector('#dashboard-mobile-navigation')`), 12_000, { label: 'the registry to open and close the mobile drawer' })
    expect(cdp.errors.filter(error => !error.includes('503') && !error.includes('Disk unavailable'))).toEqual([])
  }
  catch (error) {
    const diagnostics = await cdp.evaluate(`(() => {
      const scroll = document.querySelector('${pane} [data-sidebar-scroll]')
      const bounds = scroll?.getBoundingClientRect()
      return {
        controls: document.querySelector('[data-sidebar-order-controls]')?.innerHTML,
        scroll: scroll && bounds ? { top: scroll.scrollTop, height: scroll.clientHeight, rect: bounds.toJSON() } : null,
        dragging: document.querySelector('[data-order-dragging]')?.getAttribute('data-section-id'),
        page: document.body.innerText.slice(0, 2000),
        handles: [...document.querySelectorAll('[data-sidebar-order-handle]')].slice(0, 5).map(node => node.outerHTML),
      }
    })()`).catch(() => null)
    console.error('Sidebar browser diagnostics:', JSON.stringify({ errors: cdp.errors, missingAssets: [...missingAssets], edge: edgeDiagnostics, diagnostics }))
    throw error
  }
  finally { await browser.close() }
}
