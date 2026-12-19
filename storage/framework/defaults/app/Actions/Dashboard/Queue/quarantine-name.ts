import type { RequestInstance } from '@stacksjs/types'
import { dashboardRequestValue } from '../dashboard-request'

export function quarantineJobName(request: RequestInstance): string {
  const route = request.getParam?.('jobName')
  const params = (request as unknown as { params?: Record<string, string> }).params
  return String(route ?? '').trim()
    || String(params?.jobName ?? '').trim()
    || dashboardRequestValue(request, 'jobName')
    || dashboardRequestValue(request, 'job_name')
}
