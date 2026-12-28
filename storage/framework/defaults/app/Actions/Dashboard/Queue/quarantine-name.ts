import type { RequestInstance } from '@stacksjs/types'
import { dashboardRequestValue } from '../dashboard-request'

export function quarantineJobName(request: RequestInstance): string {
  const route = request.getParam?.('jobName')
  return String(route ?? '').trim()
    || String(request.params?.jobName ?? '').trim()
    || dashboardRequestValue(request, 'jobName')
    || dashboardRequestValue(request, 'job_name')
}
