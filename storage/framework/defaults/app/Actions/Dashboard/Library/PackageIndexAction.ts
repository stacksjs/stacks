import { Action } from '@stacksjs/actions/runtime'
import { dashboardOperationalError } from '../dashboard-response'
import { workspacePackageRowsAsync } from './library-source'

export default new Action({
  name: 'PackageIndexAction',
  description: 'Returns package data for the dashboard.',
  method: 'GET',
  apiResponse: true,
  async handle() {
    try {
      const packages = await workspacePackageRowsAsync()

      return {
        packages,
        publicCount: packages.filter(pkg => !pkg.private).length,
        privateCount: packages.filter(pkg => pkg.private).length,
        dependencyCount: packages.reduce((sum, pkg) => sum + pkg.dependencyCount, 0),
        source: 'bun.lock',
      }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Workspace packages could not be loaded.', 'PackageIndexAction')
    }
  },
})
