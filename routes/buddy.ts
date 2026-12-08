import { route } from '@stacksjs/router'

/**
 * This file is the entry point for your application's Buddy routes.
 * The routes defined here are automatically registered. Last but
 * not least, beware when deleting these pre-configured routes.
 *
 * @see https://stacksjs.com/docs/routing
 */

route.get('/versions', 'Actions/Buddy/VersionsAction') // your-domain.com/api/buddy/versions

// Admin-dashboard backends, explicitly gated by auth + admin role so
// operational job/schedule controls cannot be reached unauthenticated.
route.group({ middleware: ['auth', 'role:admin'] }, () => {
  route.post('/jobs/{id}/retry', 'Actions/Buddy/JobRetryAction')
  route.post('/jobs/{id}/cancel', 'Actions/Buddy/JobCancelAction')
  route.get('/schedule', 'Actions/Buddy/ScheduleListAction')
})
