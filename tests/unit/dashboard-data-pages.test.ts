import { describe, expect, it } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { statsOnly } from '../../storage/framework/defaults/app/Actions/Dashboard/Data/data-records'
import { midSentence, MODEL_BADGE_COLUMNS, modelBadgeTone, modelCellDisplay } from '../../storage/framework/defaults/functions/dashboard-model-format'
import { DASHBOARD_LOADER_DELAY, dashboardLoaderTimer, dashboardReloadingClass } from '../../storage/framework/defaults/functions/dashboard-loading'
import { modelNameFromSlug, modelRecordSections } from '../../storage/framework/defaults/functions/dashboard-model-record'

/**
 * The Users, Teams and Subscribers pages are the model's own list
 * (stacksjs/stacks#3277).
 *
 * Each was a second, hand-built list of a model that already had one. The
 * two drifted: row actions, selection, bulk actions, action forms, column
 * choice and filters were built on the generic list and missing where the
 * sidebar leads, and the hand-built pages only ever read the newest hundred
 * rows. The pages now host the one list under their own title and stats.
 */
const components = 'storage/framework/defaults/resources/components/Dashboard'
const read = (path: string) => dashboardSource(path, 'utf8')

describe('a page hosts the model\'s list', () => {
  const list = read(`${components}/Models/ModelRecordsDashboard.stx`)
  const hosted = read(`${components}/Data/DataModelRecords.stx`)

  it('each of the three views is the hosting page and nothing else', () => {
    for (const page of ['users', 'teams', 'subscribers']) {
      const view = read(`storage/framework/defaults/views/dashboard/data/${page}.stx`)
      expect(view).toContain(`<DataModelRecords mode="${page}" />`)
      // The list pads itself; a second gutter around it would double it.
      expect(view).not.toContain('<PageLayout')
    }
    // The second list is gone, not kept beside the first.
    expect(() => read(`${components}/Data/DataRecords.stx`)).toThrow()
  })

  it('the list can be told which model, what the page is called and where it lives', () => {
    expect(list).toContain('const hostedModel = useReactiveProp(\'model\', \'\')')
    expect(list).toContain('const slug = derived(() => hostedModel() || navigation.urlSegment(-1) || \'\')')
    expect(list).toContain('const title = derived(() => heading() || listLabel() || modelName())')
    expect(list).toContain('return description() || (forDevelopers ? `${recordLabel()} in the ${tableName()} table` : recordLabel())')
    expect(hosted).toContain(':model="recordsPage().model"')
    expect(hosted).toContain(':heading="recordsPage().title"')
    expect(hosted).toContain(':description="recordsPage().description"')
  })

  it('it loads once it is mounted: a prop is not bound while it is being set up', () => {
    // Loading sooner asked for a model named by the last part of the host's
    // own address: "No ORM model named Users".
    const script = list.slice(0, list.lastIndexOf('</script>'))
    // In onMount, after saying which list this is (dashboard-model-regions.test.ts).
    expect(script).toMatch(/onMount\(\(\) => \{\n(?: {2}[^\n]*\n)*? {2}void load\(\)\n\}\)\n/)
    // And nowhere at the top level of the script, where the prop is still empty.
    expect(script).not.toMatch(/\nvoid load\(\)\n/)
    expect(script).not.toMatch(/\nmodelPageStore\.openList\(/)
  })

  // stacksjs/stacks#3299: the numbers were the hosting page's, so `/models/user` had none.
  it('the numbers above the list are the model\'s, read again when a record changes', () => {
    const cards = read(`${components}/Data/DataStatCards.stx`)
    for (const model of ['User', 'Team', 'Subscriber'])
      expect(read(`storage/framework/defaults/app/Models/${model}.ts`)).toContain('regions: { listTop: \'DataStatCards\' },')
    expect(cards).toContain('statNumbers.set(await fetchDashboardStats(shown.mode))')
    // The same nine cards the hosting page drew, by model.
    expect([...cards.matchAll(/title: '([^']+)'/g)].map(match => match[1])).toEqual([
      'Total Users', 'New This Week', 'Email Verified',
      'Total Teams', 'Active Teams', 'Members', 'New This Month',
      'Total Subscribers', 'Subscribed', 'Unsubscribed', 'New This Month',
    ])
    // After a delete, a bulk run that did something, and one of the model's actions.
    expect((list.match(/modelPageStore\.listChanged\(slug\(\)\)/g) || []).length).toBe(3)
    expect(cards).toContain('const { changes } = useModelList()')
    expect(read('storage/framework/defaults/functions/data.ts')).toContain('`${endpointByMode[mode]}?only=stats`')
  })

  it('the hosting page says what the page is called, and puts nothing in the list', () => {
    // What goes in a slot of the list is read against the list's names first:
    // a `page` here was the list's page number, and the first card said
    // "Total undefined". The page has no slot content to get that wrong.
    expect(hosted).not.toContain('<template #')
    expect(hosted).not.toMatch(/fetchDashboardStats|StatsCard|@changed/)
    expect(list).not.toContain('<slot name="summary"')
    expect(hosted.slice(hosted.indexOf('</script>'))).toMatch(/^<\/script>\n\n<ModelRecordsDashboard(?: :\w+="[^"\n]+"){4} \/>\n$/)
  })

  it('the three endpoints can be asked for the numbers alone', () => {
    for (const name of ['User', 'Team', 'Subscriber']) {
      const action = read(`storage/framework/defaults/app/Actions/Dashboard/Data/${name}IndexAction.ts`)
      expect(action).toContain(`const rows = statsOnly(request) ? [] : await ${name}.orderByDesc('created_at').limit(100).get()`)
    }

    expect(statsOnly({ get: (key: string) => (key === 'only' ? 'stats' : undefined) })).toBe(true)
    expect(statsOnly({ get: () => undefined })).toBe(false)
    expect(statsOnly({ get: (key: string) => (key === 'only' ? 'rows' : undefined) })).toBe(false)
    // Called without a request, as a test or a job might: the rows come.
    expect(statsOnly(undefined)).toBe(false)
    expect(statsOnly({})).toBe(false)
  })

  it('the Activity log is not a list of editable records, and is left as its own page', () => {
    const view = read('storage/framework/defaults/views/dashboard/data/activity/index.stx')
    expect(view).toContain('<ActivityLog />')
    const log = read(`${components}/Data/ActivityLog.stx`)
    expect(log).toContain('fetchDashboardData<DashboardActivity>(\'activity\')')
    // It knows one model, and none of the three it used to share a file with.
    expect(log).not.toMatch(/'users'|'teams'|'subscribers'/)
  })
})

describe('while a page is being asked for', () => {
  const models = `${components}/Models`
  const list = read(`${models}/ModelRecordsDashboard.stx`)
  const script = list.slice(0, list.lastIndexOf('</script>'))
  const template = list.slice(list.lastIndexOf('</script>'))
  const hosted = read(`${components}/Data/DataModelRecords.stx`)
  const pages = ['ModelRecordsDashboard', 'ModelRecordDetail', 'ModelRecordEdit', 'ModelRecordCreate', 'ModelsOverview']

  it('each model page draws the shape of what it waits for, and no placeholder of its own', () => {
    // The list's old placeholder rows were a lone bar each under "Actions", over
    // a footer that said "No records"; the overview's were six grey blocks. A
    // page's skeleton is one of the shared ones, which draw no words
    // (tests/unit/dashboard-skeletons.test.ts).
    for (const page of [...pages, 'ModelRelatedPanels'])
      expect(read(`${models}/${page}.stx`)).not.toContain('animate-pulse')
    for (const page of pages)
      expect(read(`${models}/${page}.stx`)).toMatch(/<Skeleton(Table|Detail|Form|Cards) /)
    expect(hosted).not.toContain('animate-pulse')
    expect(hosted).not.toContain(':loading=')
  })

  it('the list says it is loading in words only when that takes long enough to notice', async () => {
    expect(DASHBOARD_LOADER_DELAY).toBe(250)
    const said: boolean[] = []
    const slow = { set: (value: boolean) => { said.push(value) } }
    // Answered before the wait is up: nothing was ever said.
    const quick = dashboardLoaderTimer(slow, 30)
    await Bun.sleep(5)
    quick()
    await Bun.sleep(45)
    expect(said).toEqual([false])
    // Still waiting when it is up: said, and unsaid when the answer comes.
    said.length = 0
    const long = dashboardLoaderTimer(slow, 10)
    await Bun.sleep(40)
    expect(said).toEqual([true])
    long()
    expect(said).toEqual([true, false])
    // Its reload mark next to the count, ended whether answered or refused.
    expect(script).toContain('const settle = dashboardLoaderTimer(slow)')
    expect(script).not.toContain('setTimeout(')
    expect(template).toContain('<span :if="slow()" role="status" aria-label="Loading"')
  })

  it('the other model pages keep no timer of their own: their skeleton waits by itself', () => {
    for (const page of pages.filter(name => name !== 'ModelRecordsDashboard')) {
      const source = read(`${models}/${page}.stx`)
      expect(source).not.toContain('const slow = state(false)')
      expect(source).not.toContain('dashboardLoaderTimer')
      expect(source).not.toContain('setTimeout(')
      expect(source).toMatch(/finally \{\n {4}(?:if \(seq === loadSeq\)\n {6})?loading\.set\(false\)/)
    }
  })

  it('before a first answer each page draws the matching shape', () => {
    expect(template).toContain('<SkeletonTable :if="!loaded()" :label="loadingLabel()" />')
    expect(read(`${models}/ModelRecordDetail.stx`)).toContain('<SkeletonDetail :if="loading() && !record()" label="Loading record" />')
    expect(read(`${models}/ModelRecordEdit.stx`)).toContain('<SkeletonForm :if="loading()" label="Loading record" />')
    expect(read(`${models}/ModelRecordCreate.stx`)).toContain('<SkeletonForm :if="loading()" label="Loading form" />')
    expect(read(`${models}/ModelsOverview.stx`)).toContain('<SkeletonCards label="Loading models" :count="6" :columns="3" :lines="1" :mark="true" />')
  })

  it('the list draws no table, footer, count or empty state before its first answer', () => {
    expect(script).toContain('const loaded = state(false)')
    expect(template).toContain('<div :if="loaded() && !error() && migrated() && rows().length > 0"')
    expect(script).toContain('const isEmpty = derived(() => loaded() && !error() && migrated() && rows().length === 0)')
    expect(script).toMatch(/if \(!loaded\(\)\)\n {4}return description\(\)/)
    expect(script).toMatch(/settle\(\)\n {4,6}loading\.set\(false\)\n {4,6}loaded\.set\(true\)/)
  })

  it('asked again, what is on the page stays, dimmed, until the answer swaps it', () => {
    expect(dashboardReloadingClass(true, 'grid')).toBe('grid opacity-50 pointer-events-none motion-safe:transition-opacity duration-150')
    expect(dashboardReloadingClass(false, 'grid')).toBe('grid motion-safe:transition-opacity duration-150')
    expect(dashboardReloadingClass(true)).toBe('opacity-50 pointer-events-none motion-safe:transition-opacity duration-150')
    // The list: one body, never hidden, so nothing collapses on a keystroke.
    expect((template.match(/<tbody/g) || []).length).toBe(1)
    expect(template).toContain('<tbody :class="bodyClass()" :aria-busy="loading() ? \'true\' : null">')
    expect(script).toContain('const bodyClass = derived(() => dashboardReloadingClass(loading(), \'divide-black/5 divide-y dark:divide-white/8\'))')
    // The record, read again after one of its actions: its cards and its
    // panels stay where they are.
    const record = read(`${models}/ModelRecordDetail.stx`)
    expect(record).toContain('<div :if="record()" :class="contentClass()" :aria-busy="loading() ? \'true\' : null" data-record-content>')
    expect(record).toContain(':if="record() && related().length > 0"')
    const load = record.slice(record.indexOf('async function loadRecord()'), record.indexOf('function reloadRelated'))
    expect(load.slice(0, load.indexOf('catch'))).not.toContain('related.set([])')
    // The overview, refreshed.
    const overview = read(`${models}/ModelsOverview.stx`)
    expect(overview).toContain('<div :if="known() && visibleModelCount() > 0" :class="groupsClass()" :aria-busy="loading() ? \'true\' : null" data-model-groups>')
    expect(overview).toContain('<Button variant="secondary" :loading="refreshing()" :disabled="loading()" @click="loadModels">')
  })

  it('a number is not given until it is known: a 0 is a count', () => {
    const cards = read(`${components}/Data/DataStatCards.stx`)
    expect(cards).toContain('const statNumbers = state<DataStats | null>(null)')
    expect(cards).toContain('return numbers ? Number(numbers[key] || 0).toLocaleString() : \'-\'')
    const overview = read(`${models}/ModelsOverview.stx`)
    expect(overview).toContain('return known() ? value.toLocaleString() : \'-\'')
    expect((overview.match(/\{\{ registryCount\(/g) || []).length).toBe(3)
    // Nor a count of matches, nor "no models", while it is still asking or after it failed.
    expect(overview).toContain('const matchingLabel = derived(() => known() ? `${visibleModelCount()} matching ${visibleModelCount() === 1 ? \'model\' : \'models\'}` : \'\')')
    expect(overview).toContain('<div :if="known() && visibleModelCount() === 0">')
    expect(overview).toMatch(/catch \(error\) \{\n {4}known\.set\(false\)/)
  })

  it('a heading does not change when the answer comes', () => {
    expect(modelNameFromSlug('user')).toBe('User')
    expect(modelNameFromSlug('social-post')).toBe('Social Post')
    expect(modelNameFromSlug('')).toBe('Record')
    for (const page of ['ModelRecordDetail', 'ModelRecordEdit'])
      expect(read(`${models}/${page}.stx`)).toContain('const modelName = derived(() => record()?.modelName || modelNameFromSlug(slug()))')
    expect(read(`${models}/ModelRecordCreate.stx`)).toContain('const modelName = derived(() => form()?.modelName || modelNameFromSlug(slug()))')
    // The list's search box is worded once, from the page's heading.
    expect(script).toContain('const searchPlaceholder = derived(() => `Search ${midSentence(heading() || listLabel() || modelName() || \'records\')}`)')
  })
})

describe('a status reads as one in a list', () => {
  it('a status-like column is a pill, as it is on the record\'s page', () => {
    expect(modelCellDisplay({ name: 'status' }, 'active')).toEqual({ kind: 'badge', text: 'Active', tone: 'positive' })
    expect(modelCellDisplay({ name: 'role' }, 'admin')).toEqual({ kind: 'badge', text: 'Admin', tone: 'neutral' })
    expect(MODEL_BADGE_COLUMNS.has('status')).toBe(true)
    // Not every column, and not every value in one.
    expect(modelCellDisplay({ name: 'name' }, 'active')).toBeNull()
    expect(modelCellDisplay({ name: 'status' }, null)).toBeNull()
    expect(modelCellDisplay({ name: 'status' }, '')).toBeNull()
    expect(modelCellDisplay({ name: 'status' }, 3)).toBeNull()
    expect(modelCellDisplay({ name: 'status' }, 'x'.repeat(33))).toBeNull()
  })

  it('the model\'s own say comes first', () => {
    expect(modelCellDisplay({ name: 'status', format: { format: 'text' } }, 'active')).toEqual({ kind: 'text', text: 'active' })
    expect(modelCellDisplay({ name: 'title', format: { format: 'badge' } }, 'pending')).toEqual({ kind: 'badge', text: 'Pending', tone: 'pending' })
  })

  it('coloured by what the word says, and only when it says it', () => {
    for (const word of ['accepted', 'active', 'Subscribed', 'PAID', 'published', 'verified'])
      expect(modelBadgeTone(word)).toBe('positive')
    for (const word of ['inactive', 'unsubscribed', 'bounced', 'failed', 'Cancelled', 'suspended'])
      expect(modelBadgeTone(word)).toBe('negative')
    for (const word of ['pending', 'draft', 'in progress', 'in-progress', 'queued'])
      expect(modelBadgeTone(word)).toBe('pending')
    // A role or a plan is a word out of a few too, and says neither.
    for (const word of ['admin', 'member', 'pro', 'email', '', null, undefined, 7])
      expect(modelBadgeTone(word)).toBe('neutral')
  })

  it('a label inside a sentence keeps the names in it', () => {
    expect(['Inquiries', 'Social Posts', 'Other Clio leads', 'API Keys', 'Mailing list', 'records'].map(midSentence))
      .toEqual(['inquiries', 'social posts', 'other Clio leads', 'API keys', 'mailing list', 'records'])
  })

  it('the list and the record\'s page draw the pill with one component', () => {
    const list = read(`${components}/Models/ModelRecordsDashboard.stx`)
    expect(list).toContain('<ModelBadge :if="cellKind(row, column) === \'badge\'" :text="cellValue(row, column)" :tone="cellTone(row, column)" />')
    expect(read(`${components}/Models/ModelRecordDetail.stx`)).toContain('<ModelBadge :if="detail.kind === \'badge\'" :text="detail.value" :tone="detail.tone || \'neutral\'" />')
    const sections = modelRecordSections({
      modelName: 'Team',
      row: { id: 1, status: 'inactive' },
      columns: [{ name: 'status', label: 'Status', type: 'text' }],
      updateColumns: [],
      fields: [],
      relations: {},
      relationNames: {},
      writeCapabilities: { create: false, update: false, destroy: false, invite: false, anonymize: false },
      anonymized: false,
      actions: [],
    })
    expect(sections.flatMap(section => section.details)[0]).toMatchObject({ kind: 'badge', value: 'Inactive', tone: 'negative' })
  })
})
