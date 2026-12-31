import { describe, expect, it } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')

function readSource(relPath: string): string {
  return dashboardSource(resolve(ROOT, relPath), 'utf8')
}

describe('Round 4 Commit 6a: Model UX & A11y (#32-#35)', () => {
  it('#32: ModelRecordEdit and ModelRecordCreate intercept SPA navigation when dirty and ModelRecordEdit confirms before discarding dirty row edits', () => {
    const edit = readSource('storage/framework/defaults/resources/components/Dashboard/Models/ModelRecordEdit.stx')
    expect(edit).toContain('requestLeave($event, listHref())')
    expect(edit).toContain('requestLeave($event, viewHref())')
    expect(edit).toContain('useEventListener(\'click\'')
    expect(edit).toContain('pendingRowSwitch')
    expect(edit).toContain('rowEditorDirty')
    expect(edit).not.toMatch(/\b(?:window|document)\./)

    const create = readSource('storage/framework/defaults/resources/components/Dashboard/Models/ModelRecordCreate.stx')
    expect(create).toContain('requestLeave($event, listHref())')
    expect(create).toContain('useEventListener(\'click\'')
    expect(create).not.toMatch(/\b(?:window|document)\./)
  })

  it('#33: ModelRelationPicker supports @click alongside @mousedown.prevent, scrolls active option into view, and shows 20-item cap hint', () => {
    const picker = readSource('storage/framework/defaults/resources/components/Dashboard/Models/ModelRelationPicker.stx')
    expect(picker).toContain('scrollElementIntoView(optionId(nextIndex))')
    expect(picker).toContain('@mousedown.prevent @click="choose(option)"')
    expect(picker).toContain('options().length >= 20')
    expect(picker).toContain('Showing first 20 matches')
  })

  it('#34: ModelMarkdownInput wires tablist/tabpanel ARIA attributes and moves keyboard focus on Arrow/Home/End keys', () => {
    const md = readSource('storage/framework/defaults/resources/components/Dashboard/Models/ModelMarkdownInput.stx')
    expect(md).toContain(':aria-controls="writePanelId()"')
    expect(md).toContain(':aria-controls="previewPanelId()"')
    expect(md).toContain('role="tabpanel" :aria-labelledby="writeTabId()"')
    expect(md).toContain('role="tabpanel" :aria-labelledby="previewTabId()"')
    expect(md).toContain('(nextPreview ? previewTabButton.current : writeTabButton.current)?.focus()')
  })

  it('#35: ModelUploadInput wires aria-describedby/required and ModelActionForm & ModelRecordEdit avoid duplicate form IDs while keeping model-edit-form', () => {
    const upload = readSource('storage/framework/defaults/resources/components/Dashboard/Models/ModelUploadInput.stx')
    expect(upload).toContain(':aria-describedby="describedBy()"')
    expect(upload).toContain(':required="required() && !value()"')

    const actionForm = readSource('storage/framework/defaults/resources/components/Dashboard/Models/ModelActionForm.stx')
    expect(actionForm).toContain('useId(\'model-action-form\')')
    expect(actionForm).toContain(':id="formId"')
    expect(actionForm).toContain(':form="formId"')

    const edit = readSource('storage/framework/defaults/resources/components/Dashboard/Models/ModelRecordEdit.stx')
    expect(edit).toContain('id="model-edit-form"')
    expect(edit).toContain(':id="relatedDraftFormId"')
  })
})
