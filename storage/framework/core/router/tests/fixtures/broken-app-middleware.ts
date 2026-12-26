/** Run from a project directory whose `app/` middleware does not load. */
const { createStacksRouter, middlewareAliases } = await import('../../src/stacks-router')

const report: Record<string, unknown> = {}
report.aliases = await middlewareAliases().then(aliases => Object.keys(aliases).length, (error: Error) => error.message)

const router = createStacksRouter({ autoDiscoverRoutes: false } as never)
let ran = false
router.get('/guarded', () => {
  ran = true
  return { ok: true }
}).middleware('Logger' as never)
report.status = (await router.handleRequest(new Request('http://localhost/guarded'))).status
report.ran = ran
console.log(`REPORT ${JSON.stringify(report)}`)
process.exit(0)
