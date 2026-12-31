import type { Model } from '@stacksjs/types'
import { Glob } from 'bun'
import { Action } from '@stacksjs/actions/runtime'
import { path } from '@stacksjs/path'
import { countRows } from '../../../../resources/functions/dashboard/data'
import { dashboardModelSources, resolveDashboardModel } from '../../../../resources/functions/dashboard/model-access'
import { dashboardOperationalError } from '../dashboard-response'

export default new Action({
  name: 'GetModels',
  description: 'Gets the application models.',
  method: 'GET',

  async handle() {
    try {
      const glob = new Glob('**/*.ts')
      const scanOptions = { cwd: path.userModelsPath(), onlyFiles: true }
      const displayModels: Model[] = []
      const sources = dashboardModelSources()

      for await (const file of glob.scan(scanOptions)) {
        const candidate = (await import(path.userModelsPath(file))).default as Model
        const model = await resolveDashboardModel(candidate.name || '', candidate, sources)
        if (!model) continue

        if (model.dashboard?.highlight !== undefined && model.dashboard?.highlight !== false)
          displayModels.push(model)
      }

      if (!displayModels.length) {
        // If no models should be highlighted, return up to 8 accessible models.
        for await (const file of glob.scan(scanOptions)) {
          const candidate = (await import(path.userModelsPath(file))).default as Model
          const model = await resolveDashboardModel(candidate.name || '', candidate, sources)
          if (!model) continue

          displayModels.push(model)
        }
      }

      if (displayModels.length > 8)
        displayModels.length = 8
      displayModels.sort((a, b) => (a.name || '').localeCompare(b.name || ''))

      return await Promise.all(displayModels.map(async model => ({
        model: model.name,
        total: await countRows(model),
      })))
    }
    catch (error) {
      return dashboardOperationalError(error, 'Dashboard models could not be loaded.', 'GetModels')
    }
  },
})
