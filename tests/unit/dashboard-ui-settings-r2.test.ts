import { describe, expect, it } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '../..')

function readComponent(relPath: string): string {
  return dashboardSource(join(ROOT, 'storage/framework/defaults/resources/components/Dashboard', relPath), 'utf8')
}

describe('Phase 5b: Shared UI primitives accessibility & ergonomics', () => {
  it('Dropdown and DropdownItem implement WAI-ARIA menu keyboard behavior', () => {
    const dropdown = readComponent('UI/Dropdown.stx')
    expect(dropdown).toContain("focusTarget: 'first' | 'last' = 'first'")
    expect(dropdown).toContain("event.key === 'ArrowUp' ? 'last' : 'first'")
    expect(dropdown).toContain("event.key === 'Tab'")

    const item = readComponent('UI/DropdownItem.stx')
    expect(item.match(/tabindex="-1"/g)?.length).toBe(2)
  })

  it('Modal and Drawer prevent drag-release backdrop closes and enforce accessible headings/autofocus', () => {
    const modal = readComponent('UI/Modal.stx')
    expect(modal).toContain('handleBackdropMousedown')
    expect(modal).toContain('backdropPressed && event.target === event.currentTarget')
    expect(modal).toContain('<h2 :if="liveTitle()" :id="titleId"')

    const drawer = readComponent('UI/Drawer.stx')
    expect(drawer).toContain('handleBackdropMousedown')
    expect(drawer).toContain("element.querySelector<HTMLElement>('[autofocus]:not([disabled])')")
    expect(drawer).toContain('<header :if="liveTitle() || liveDescription() || liveClosable()"')
  })

  it('Input supports password visibility toggle and non-colliding left icon padding', () => {
    const input = readComponent('UI/Input.stx')
    expect(input).toContain("useReactiveProp('revealable', true)")
    expect(input).toContain('togglePasswordVisibility')
    expect(input).toContain("passwordRevealed() ? liveHidePasswordLabel() : liveShowPasswordLabel()")
    // Appended to the box classes the server renders, hence the leading space.
    expect(input).toContain("class=\"{{ ssrBoxClass }}{{ $slots.iconLeft ? ' !pl-8' : '' }}\"")
  })

  it('Toggle, SearchFilter, Tabs, ConfirmDialog, CopyButton, StatsCard, ChartCard, and Table meet WCAG 2.1 AA contracts', () => {
    const toggle = readComponent('UI/Toggle.stx')
    expect(toggle).toContain(':aria-describedby="describedBy()"')

    const searchFilter = readComponent('UI/SearchFilter.stx')
    expect(searchFilter).toContain("event.key === 'Escape' && term()")

    const tabs = readComponent('UI/Tabs.stx')
    expect(tabs).toContain('aria-orientation="horizontal"')
    expect(tabs).toContain('enabled.some(tab => tab.id === requested)')

    const confirm = readComponent('UI/ConfirmDialog.stx')
    expect(confirm).toContain('autofocus')
    expect(confirm).toContain('<div aria-hidden="true"')

    const copyBtn = readComponent('UI/CopyButton.stx')
    expect(copyBtn).toContain('copyFailed')
    expect(copyBtn).toContain('Could not copy to clipboard')

    const statsCard = readComponent('UI/StatsCard.stx')
    expect(statsCard).toContain('Increased by ')
    expect(statsCard).toContain('Decreased by ')

    const chartCard = readComponent('UI/ChartCard.stx')
    expect(chartCard).toContain("useReactiveProp('error'")
    expect(chartCard).toContain("useReactiveProp('empty'")
    expect(chartCard).toContain("useReactiveProp('summary'")

    const table = readComponent('UI/Table.stx')
    expect(table).toContain('if (!isHidden && visibleColumns().length <= 1)')
    expect(table).toContain('closeColumnMenuAndFocus()')
    expect(table).toContain('handleSearchKeydown($event)')
    expect(table).toContain("row[actionLabelKey()] || row[rowKey()]")
    expect(table).toContain('<tbody :else :class="bodyClass()"')
    expect(table).toContain('<span aria-live="polite">Showing')
  })

  it('ModelRelationPicker, ModelUploadInput, and ModelMarkdownInput harden ARIA and resilience', () => {
    const picker = readComponent('Models/ModelRelationPicker.stx')
    expect(picker).toContain(':aria-activedescendant=')
    expect(picker).toContain('event.stopPropagation()')
    expect(picker).toContain('searchInput.current?.focus()')
    expect(picker).toContain('Try again')

    const upload = readComponent('Models/ModelUploadInput.stx')
    expect(upload).toContain('focus-within:ring-2')
    expect(upload).toContain('finally {\n    uploading.set(false)\n  }')

    const md = readComponent('Models/ModelMarkdownInput.stx')
    expect(md).toContain(':show="!previewing()"')
    expect(md).toContain('handleTabKeydown')
    expect(md).toContain(':aria-describedby="describedBy()"')
  })
})

describe('Phase 5b: Auth, AccessTokens, Settings, and POS Cart UX', () => {
  it('Auth forms enforce 8-char password reset, double-submit guards, progressbar ARIA, and autofocus', () => {
    const reset = readComponent('Auth/ResetPassword.stx')
    // The password policy's minimum, never under 8 (stacksjs/stacks#3604).
    expect(reset).toContain('!tooShort() && confirmation().length > 0')
    expect(reset).toContain('count >= 8 ? count : 8')
    expect(reset).toContain('role="progressbar"')
    expect(reset).toContain('motion-safe:animate-spin')

    const register = readComponent('Auth/Register.stx')
    // A second submit is refused before anything else; an invalid form is never sent.
    expect(register).toMatch(/if \(isLoading\(\)\)\s+return\s+submitted\.set\(true\)\s+if \(!validateForm\(\)\)\s+return\s+emit\('submit'/)
    expect(register).toContain('role="progressbar"')

    const forgot = readComponent('Auth/ForgotPassword.stx')
    expect(forgot).toContain('autocomplete="email"')
    expect(forgot).toContain('role="status"')

    const twoFa = readComponent('Auth/TwoFactorLogin.stx')
    expect(twoFa).toContain('autofocus')

    const magic = readComponent('Auth/MagicLink.stx')
    expect(magic).toContain('motion-safe:animate-spin')
  })

  it('AccessTokens and AccessTokenCreateDialog guard uncopied tokens, safe dates, and per-row labels', () => {
    const tokens = readComponent('Auth/AccessTokens.stx')
    expect(tokens).toContain('Number.isNaN(expiresAt)')
    expect(tokens).toContain(":ariaLabel=\"msg('accessTokens.revokeAria', { name: row.name })\"")

    const create = readComponent('Auth/AccessTokenCreateDialog.stx')
    expect(create).toContain('copyToClipboard')
    expect(create).toContain('confirmingCloseUncopied')
    expect(create).toContain('title="{{ ssrAuth.accessTokenCreate.closeUncopiedTitle }}"')
  })

  it('Settings workspace guards dirty switches, editor Cmd+F, reverts, destructive confirms, and busy checks', () => {
    const settings = readComponent('Settings/SettingsDashboard.stx')
    expect(settings).toContain("kind: 'file', name")
    expect(settings).toContain('@click="requestDiscard(\'reload\')">Revert</Button>')
    expect(settings).toContain('!saving() && isDirty()')

    const search = readComponent('Settings/DashboardSettingsSearch.stx')
    expect(search).toContain('isEditingTarget(event.target)')

    const editor = readComponent('Settings/SettingsCodeEditor.stx')
    expect(editor).toContain(':label="label()"')

    const picker = readComponent('Settings/SettingsPicker.stx')
    expect(picker).toContain(":role=\"error() ? 'alert' : null\"")

    const mail = readComponent('Settings/MailSettingsDashboard.stx')
    expect(mail).toContain('setUnsavedSettingsPane')
    expect(mail).toContain('<SkeletonForm label="Loading mail settings"')
    expect(mail).toContain('confirmingRevert')

    const dns = readComponent('Settings/DnsRecordsSettings.stx')
    expect(dns).toContain(':closable="!saving()"')
    expect(dns).toContain('<CopyButton :value="record.value"')
    expect(dns).toContain('placeholder=""')

    const appearance = readComponent('Settings/AppearanceSettingsDashboard.stx')
    expect(appearance).toContain('@click="resetAll()"')
    expect(appearance).toContain('confirmingReset')
    expect(appearance).toContain('@confirm="confirmResetAll()"')

    const themeManager = readComponent('Settings/DashboardThemeManager.stx')
    expect(themeManager).toContain('removeCandidate')
    expect(themeManager).toContain('<ConfirmDialog')
    expect(themeManager).toContain('@confirm="deleteTheme()"')

    const updates = readComponent('Settings/SoftwareUpdateDashboard.stx')
    expect(updates).toContain('if (busy())\n    return')

    const posCart = readComponent('Commerce/CommercePosCart.stx')
    expect(posCart).toContain('confirmingClear')
  })
})
