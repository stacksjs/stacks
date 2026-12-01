import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { log } from '@stacksjs/logging'
import { response } from '@stacksjs/router'
import process from 'node:process'
import { dashboardOperationalError } from '../dashboard-response'
import { CommandArgumentsError, commandInventory, commandRunPolicy, runProjectCommand, splitCommandArguments } from './command-run'

/**
 * Runs one of the application's own commands from the dashboard's Commands
 * page, as `./buddy <name> ...arguments`, and returns its output.
 *
 * Refused outright unless the dashboard runs locally: a run starts a process
 * on the server, and a hosted dashboard is not the place to offer that, to any
 * role. Only a command the inventory lists can run; see `./command-run.ts`.
 *
 * Locally it still needs a signed-in user, as the remote command runner does
 * (stacksjs/stacks#960): its route uses `authenticatedGuard`, not `guard()`,
 * which drops auth on a local deployment and would leave an unauthenticated
 * command runner on any developer machine reachable on the network. Each run
 * is logged before it starts and when it ends.
 */
export default new Action({
  name: 'CommandRunAction',
  description: 'Runs one of the application\'s commands on a local deployment.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const user = (await request.user()) ?? null
    if (!user)
      return response.json({ message: 'Sign in to the dashboard to run commands.' }, 401)

    const policy = commandRunPolicy()
    if (!policy.allowed)
      return response.json({ message: policy.reason }, 403)

    const name = request.get('name')
    const typed = request.get('arguments') ?? ''
    if (typeof name !== 'string' || !name)
      return response.json({ message: 'Choose a command to run.' }, 422)
    if (typeof typed !== 'string')
      return response.json({ message: 'Arguments must be text.', errors: { arguments: 'Arguments must be text.' } }, 422)

    let args: string[]
    try {
      args = splitCommandArguments(typed)
    }
    catch (error) {
      if (error instanceof CommandArgumentsError)
        return response.json({ message: error.message, errors: { arguments: error.message } }, 422)
      throw error
    }

    const projectRoot = process.cwd()
    try {
      const { items } = await commandInventory(projectRoot)
      if (!items.some(item => item.name === name))
        return response.json({ message: `${name} is not one of this application's commands.` }, 404)

      const identity = String((user as { email?: string, id?: unknown }).email ?? (user as { id?: unknown }).id ?? 'unknown')
      const invocation = ['./buddy', name, ...args].map(word => JSON.stringify(word)).join(' ')
      // Not `log.debug`: this is the record, at a level that ships.
      await log.info(`[dashboard] ${identity} started ${invocation}`)
      const result = await runProjectCommand(projectRoot, name, args)
      await log.info(`[dashboard] ${identity} finished ${invocation}: ${result.timedOut ? 'timed out' : `exited ${result.exitCode}`} in ${result.durationMs}ms`)
      return Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
    }
    catch (error) {
      return dashboardOperationalError(error, 'The command could not be run.', 'CommandRunAction', 500)
    }
  },
})
