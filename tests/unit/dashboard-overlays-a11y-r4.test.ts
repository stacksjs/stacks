import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createDashboardShortcutHandler } from '../../storage/framework/defaults/functions/dashboard-shortcuts'

const ROOT = resolve(import.meta.dir, '../..')

function readSource(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8')
}

describe('Round 4 Commit 4b: Overlays, Controls & Combobox A11y (#149-#154, #160-#161, #170-#172, #174)', () => {
  it('#149 & #175: Drawer dialog spans full viewport for sidebar backdrop clicks and includes -webkit-backdrop-filter', () => {
    const layout = readSource('storage/framework/defaults/views/dashboard/layouts/default.stx')
    expect(layout).toContain('html .dashboard-modal-layer.dashboard-drawer-dialog')

    const drawer = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Drawer.stx')
    expect(drawer).toContain('-webkit-backdrop-filter: blur(2px)')
  })

  it('#150: DropdownItem supports reactive icon, disabled, danger, and active props in <script client>', () => {
    const item = readSource('storage/framework/defaults/resources/components/Dashboard/UI/DropdownItem.stx')
    expect(item).toContain('<script client>')
    expect(item).toContain('useReactiveProp(\'icon\'')
    expect(item).toContain('useReactiveProp(\'disabled\'')
    expect(item).toContain(':disabled="liveDisabled()"')
    expect(item).toContain(':if="liveIcon()"')
  })

  it('#151 & #172: MobileSidebar defers to open <dialog>, uses non-button backdrop, fixes fixed-element focus trap, and shortcuts ignore overlays', () => {
    const mobile = readSource('storage/framework/defaults/resources/components/Dashboard/MobileSidebar.stx')
    expect(mobile).toContain('querySelector(\'dialog[open]\')')
    expect(mobile).toContain('getClientRects().length > 0')
    expect(mobile).not.toContain('offsetParent !== null')
    expect(mobile).toContain('<div\n      aria-hidden="true"\n      class="absolute inset-0 h-full w-full bg-neutral-950/55')

    let searchOpened = false
    const handler = createDashboardShortcutHandler({
      openSearch: () => { searchOpened = true },
      openHelp: () => {},
      openSettings: () => true,
      isReordering: () => false,
      exitReorderMode: () => {},
      isHelpOpen: () => false,
      closeHelp: () => {},
      navigate: () => {},
    })

    // Inside mobile sidebar overlay, '/' must not open global search
    handler.handleKeydown({
      key: '/',
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      isComposing: false,
      target: {
        tagName: 'DIV',
        closest: (sel: string) => sel.includes('dashboard-mobile-sidebar-open'),
      },
      preventDefault: () => {},
    } as unknown as KeyboardEvent)
    expect(searchOpened).toBe(false)
  })

  it('#152: Modal renders description-only header and adds -webkit-backdrop-filter', () => {
    const modal = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Modal.stx')
    expect(modal).toContain(':if="liveTitle() || liveDescription() || (liveClosable() && liveShowCloseButton())"')
    expect(modal).toContain('-webkit-backdrop-filter: blur(4px)')
  })

  it('#153: GlobalSearch and ProjectSwitcher enforce combobox/listbox ARIA and synchronous selectedIndex reset', () => {
    const search = readSource('storage/framework/defaults/resources/components/Dashboard/GlobalSearch.stx')
    expect(search).toContain('function scheduleSearch(value: string): void {\n  selectedIndex.set(0)')
    expect(search).toContain('role="option"\n              tabindex="-1"')
    expect(search).toContain('role="group" :aria-label="group.type"')
    // Alerts and empty state live outside role="listbox"
    const listboxStart = search.indexOf('id="global-search-listbox"')
    const errorAlertPos = search.indexOf('role="alert"')
    expect(errorAlertPos).toBeLessThan(listboxStart)

    const switcher = readSource('storage/framework/defaults/resources/components/Dashboard/ProjectSwitcher.stx')
    expect(switcher).toContain('role="option"\n          tabindex="-1"')
    expect(switcher).toContain('<span class="sr-only">Current project</span>')
    expect(switcher).toContain('<span class="sr-only">Dashboard running</span>')
  })

  it('#154: Dropdown uses closest([role=menuitem]), handles ArrowUp from -1, stops Escape propagation, and wires aria-controls/labelledby', () => {
    const dropdown = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Dropdown.stx')
    expect(dropdown).toContain('closest<HTMLElement>(\'[role="menuitem"]\')')
    expect(dropdown).toContain('currentIndex < 0 ? items.length - 1')
    expect(dropdown).toContain('event.stopPropagation()')
    expect(dropdown).toContain('aria-controls')
    expect(dropdown).toContain(':aria-labelledby="triggerId"')
  })

  it('#160 & #176: Toggle and Checkbox emit <script server> SSR attributes and Checkbox avoids compounded opacity-60', () => {
    const toggle = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Toggle.stx')
    expect(toggle).toContain('<script server>')
    expect(toggle).toContain('ssrName')
    expect(toggle).toContain('aria-label="{{ ssrLabel }}"')

    const checkbox = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Checkbox.stx')
    expect(checkbox).toContain('<script server>')
    expect(checkbox).toContain('ssrName')
    expect(checkbox).toContain('aria-label="{{ ssrLabel }}"')
    expect(checkbox.match(/opacity-60/g)?.length).toBe(1)
  })

  it('#161: Toast containers pause on focusin/focusout and mount persistent polite & assertive live regions', () => {
    for (const path of [
      'storage/framework/defaults/views/dashboard/layouts/default.stx',
      'storage/framework/defaults/views/dashboard/layouts/settings.stx',
    ]) {
      const src = readSource(path)
      expect(src).toContain('@focusin="pauseToast(toast.id)"')
      expect(src).toContain('@focusout="resumeToast(toast.id)"')
      expect(src).toContain('aria-live="assertive" aria-atomic="false"')
      expect(src).toContain('aria-live="polite" aria-atomic="false"')
    }
  })

  it('#166 & #170: Input re-masks password when disabled and Input/Textarea use ring-blue-500/40', () => {
    const input = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Input.stx')
    expect(input).toContain('canRevealPassword() && passwordRevealed()')
    expect(input).toContain('if (liveDisabled() && passwordRevealed())')
    expect(input).toContain('focus:ring-blue-500/40')

    const textarea = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Textarea.stx')
    expect(textarea).toContain('focus:ring-blue-500/40')
  })

  it('#171: Pagination uses effectivePage() everywhere and provides :key and descriptive ariaLabel', () => {
    const pagination = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Pagination.stx')
    expect(pagination).toContain('const current = effectivePage()')
    expect(pagination).toContain(':disabled="effectivePage() <= 1"')
    expect(pagination).toContain(':disabled="effectivePage() >= totalPages()"')
    expect(pagination).toContain(':key="String(page)"')
    expect(pagination).toContain(':ariaLabel="\'Page \' + page"')
  })

  it('#174: DashboardSettingsSearch uses Cmd/Ctrl+K instead of hijacking Cmd/Ctrl+F', () => {
    const search = readSource('storage/framework/defaults/resources/components/Dashboard/Settings/DashboardSettingsSearch.stx')
    expect(search).toContain('event.key.toLowerCase() !== \'k\'')
    expect(search).not.toContain('event.key.toLowerCase() !== \'f\'')
  })
})
