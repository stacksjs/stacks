import { describe, expect, it } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { resolve } from 'node:path'

/**
 * What the dashboard says about a user who is anonymized instead of deleted
 * (stacksjs/stacks#3253): before the button is pressed, after it, and
 * wherever the account is shown from then on.
 */
function source(path: string): string {
  return dashboardSource(resolve(path), 'utf8')
}

describe('a delete that may anonymize says so', () => {
  it('both delete confirmations pass it on, and report the outcome', () => {
    const components = 'storage/framework/defaults/resources/components/Dashboard'
    // The Users page is the model's own list now (stacksjs/stacks#3277), so
    // there are two places a user is deleted from, not three.
    const page = source(`${components}/Models/ModelRecordDetail.stx`)
    expect(page).toContain(':description="modelDeleteWarning(title() || modelName(), Boolean(record()?.writeCapabilities.anonymize))"')
    expect(page).toContain('const outcome = await deleteModelRecord(slug(), recordId())')
    const browser = source(`${components}/Models/ModelRecordsDashboard.stx`)
    expect(browser).toContain('return modelDeleteWarning(`Row ${rowId(row)}`, writeCapabilities().anonymize)')
    expect(browser).toContain('const outcome = await deleteModelRecord(slug(), rowId(row))')
  })
})

describe('an anonymized account is named for what it is', () => {
  const components = 'storage/framework/defaults/resources/components/Dashboard'

  it('in the list, not shown as its stored placeholders', () => {
    // The first column erasure emptied names the row; the rest say removed.
    const list = source(`${components}/Models/ModelRecordsDashboard.stx`)
    expect(list).toContain('if (!isAnonymized(row) || !anonymizedColumns().includes(column.name))')
    expect(list).toContain('return first?.name === column.name ? `Anonymized ${oneRecord()}` : \'Removed\'')
    expect(list).toContain('anonymizedColumns.set(data.anonymizedColumns ?? [])')
    // Which columns those are is the erasure rules' to say, not the page's.
    const show = source('storage/framework/defaults/app/Actions/Dashboard/Models/ModelShowAction.ts')
    expect(show).toContain('const personal = await personalColumns(modelName).catch(() => [] as string[])')
    expect(show).toContain('response.anonymizedColumns = personal.filter(column => response.columns.includes(column))')
  })

  it('on its own page, with a note saying what happened', () => {
    const page = source(`${components}/Models/ModelRecordDetail.stx`)
    expect(page).toContain(':if="record()?.anonymized" role="note"')
    expect(page).toContain('This account was anonymized. Its name and email were removed and it can no longer sign in. Records that refer to it were kept.')
  })
})

describe('an anonymized account can be viewed and nothing else', () => {
  // Its name and email are gone, so there is nothing to edit, and deleting it
  // again would only anonymize what already is (stacksjs/stacks#3254).
  const components = 'storage/framework/defaults/resources/components/Dashboard'

  it('its row in the list keeps the eye and loses the pencil and trash', () => {
    const browser = source(`${components}/Models/ModelRecordsDashboard.stx`)
    expect(browser).toContain('anonymizedIds.set((data.anonymizedIds ?? []).map(String))')
    expect(browser).toContain(':canUpdate="writeCapabilities().update && !isAnonymized(row)"')
    expect(browser).toContain(':canDestroy="writeCapabilities().destroy && !isAnonymized(row)"')
  })

  it('its own page has no Edit or Delete button', () => {
    const page = source(`${components}/Models/ModelRecordDetail.stx`)
    expect(page).toContain('const canEdit = derived(() => Boolean(record()?.writeCapabilities.update) && !record()?.anonymized)')
    expect(page).toContain('const canDelete = derived(() => Boolean(record()?.writeCapabilities.destroy) && !record()?.anonymized)')
  })

  it('its edit page, reached by address, says why there is no form', () => {
    const edit = source(`${components}/Models/ModelRecordEdit.stx`)
    // Anonymized comes first and decides alone: a record with fields to
    // change, or related rows it could be given, is still not editable.
    expect(edit).toContain('const canEdit = derived(() => !anonymized() && ((Boolean(record()?.writeCapabilities.update) && writable().length > 0) || editablePanels().length > 0))')
    // And the form, related rows included, is only ever shown when it may be.
    expect(edit).toContain('<div :if="!loading() && canEdit()" class="flex flex-col gap-6">\n    <form id="model-edit-form"')
    const gate = edit.indexOf('<div :if="!loading() && canEdit()"')
    const forms = [...edit.matchAll(/<form\b/g)].map(match => match.index)
    expect(forms.length).toBeGreaterThan(0)
    expect(forms.every(at => at > gate)).toBe(true)
    expect(edit).toContain(':if="!loading() && anonymized()"')
    expect(edit).toContain('title="This account was anonymized"')
    // Not the message for a model that allows no edits at all.
    expect(edit).toContain(':if="!loading() && record() && !canEdit() && !anonymized()"')
  })
})
