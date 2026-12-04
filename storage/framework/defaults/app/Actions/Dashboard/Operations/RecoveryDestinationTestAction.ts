import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { S3BackupDestinationAdapter } from '@stacksjs/ts-cloud'
import { requireDashboardAdmin } from '../dashboard-response'
import { appendOperatorEvent } from './control-plane'
import { recoveryEnvironment, recoveryRuntime, safeRecoveryDestination } from './recovery-runtime'

export default new Action({
  name: 'RecoveryDestinationTestAction',
  description: 'Tests recovery destination write, read, checksum, and cleanup behavior.',
  method: 'POST',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const runtime = recoveryRuntime()
    const { controlPlane } = recoveryEnvironment()
    const destination = runtime.store.getDestination(String(request.getParam('id') || ''))
    if (!destination || destination.projectId !== controlPlane.project.id)
      return response.json({ message: 'Recovery destination not found.' }, 404)
    if (destination.provider === 'aws_backup')
      return response.json({ message: 'AWS Backup destinations are verified by creating a provider recovery point.' }, 409)

    try {
      await new S3BackupDestinationAdapter(runtime.secrets).test(destination)
      const tested = runtime.store.recordDestinationTest(destination.id, { ok: true })
      await appendOperatorEvent(request, 'backup.destination_tested', { destinationId: destination.id, ok: true })
      return { success: true, destination: safeRecoveryDestination(tested), message: `${destination.name} passed write, read, checksum, and cleanup checks.` }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error('[dashboard/operations] RecoveryDestinationTestAction failed:', message)
      runtime.store.recordDestinationTest(destination.id, { ok: false, error: message })
      await appendOperatorEvent(request, 'backup.destination_tested', { destinationId: destination.id, ok: false })
      return response.json({ message: 'Recovery destination connectivity test failed.' }, 502)
    }
  },
})
