import { Action } from '@stacksjs/actions/runtime'
import process from 'node:process'
import { dashboardOperationalError } from '../dashboard-response'
import { commandInventory, commandRunPolicy } from './command-run'

export default new Action({
  name: 'CommandIndexAction',
  description: 'Lists commands registered by the application.',
  method: 'GET',
  async handle() {
    try {
      const { items, registered } = await commandInventory(process.cwd())

      return {
        items,
        // Whether the page may offer to run them, and why not when it may not.
        run: commandRunPolicy(),
        stats: {
          total: items.length,
          aliases: items.reduce((sum, item) => sum + (item.aliases?.length || 0), 0),
          options: items.reduce((sum, item) => sum + (item.options?.length || 0), 0),
          registered,
        },
      }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Command sources could not be loaded.', 'CommandIndexAction')
    }
  },
})
