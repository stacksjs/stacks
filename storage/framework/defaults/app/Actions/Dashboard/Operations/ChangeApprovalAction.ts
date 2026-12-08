import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { isLocalDeployment } from '@stacksjs/env'
import { response } from '@stacksjs/router'
import { requireDashboardAdmin } from '../dashboard-response'
import { appendOperatorEvent, dashboardOperator, operationsControlPlane } from './control-plane'
import { stringValue } from './recovery-input'
import { releaseStore } from './operations-runtime'

export default new Action({
  name: 'ChangeApprovalAction',
  description: 'Approves or rejects a release awaiting operator review.',
  method: 'POST',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const body = request.all() as Record<string, unknown>
    const decision = stringValue(body.decision)
    if (!['approved', 'rejected'].includes(decision))
      return response.json({ message: 'Decision must be approved or rejected.' }, 422)
    const store = releaseStore()
    const release = store.get(String(request.getParam('id') || ''))
    if (!release || release.projectId !== operationsControlPlane().project.id)
      return response.json({ message: 'Release approval was not found.' }, 404)
    if (release.status !== 'awaiting_approval')
      return response.json({ message: 'This release is no longer awaiting approval.' }, 409)
    const actor = await dashboardOperator(request)
    if (!isLocalDeployment() && decision === 'approved' && release.actorId && release.actorId === actor.id)
      return response.json({ message: 'A release cannot be approved by the same operator who created it.' }, 403)
    const comment = stringValue(body.comment) || undefined
    const updated = store.approve(release.id, { actorId: actor.id, decision: decision as 'approved' | 'rejected', comment })
    await appendOperatorEvent(request, `release.${decision}`, {
      releaseId: release.id,
      decision,
      comment: comment ?? null,
    }, release.id)
    return { success: true, release: updated, approvals: store.approvals(release.id) }
  },
})
