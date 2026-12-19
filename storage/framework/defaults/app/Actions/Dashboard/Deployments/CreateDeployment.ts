import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { join } from 'node:path'
import process from 'node:process'
import { Deployment } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, dashboardOperationalIssue, requireDashboardAdmin } from '../dashboard-response'
import { booleanValue, deploymentCommandArgs, deploymentDryRun, deploymentPreviewCommandArgs } from './deployment-input'
import { runDeploymentPreview } from './deployment-preview'

function gitValue(args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], {
    cwd: process.cwd(),
    stdout: 'pipe',
    stderr: 'ignore',
  })
  if (result.exitCode !== 0)
    throw new Error('Git metadata could not be resolved for this deployment.')
  return new TextDecoder().decode(result.stdout).trim()
}

let activeDeploymentPid: number | null = null
let deploymentStarting = false
const DEPLOYMENT_MAX_DURATION_MS = 30 * 60_000

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  }
  catch {
    try {
      process.kill(pid, signal)
    }
    catch {
      // Process already exited
    }
  }
}

export default new Action({
  name: 'CreateDeployment',
  description: 'Starts a confirmed non-interactive buddy deployment.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    let dryRun: boolean
    try {
      dryRun = deploymentDryRun(request.get('dryRun'), request.get('dry_run'))
    }
    catch {
      return response.json({ success: false, message: 'The dry run flag must be a boolean.' }, { status: 422 })
    }
    if (dryRun) {
      let previewArgs: string[]
      try {
        previewArgs = deploymentPreviewCommandArgs({
          environment: request.get('environment'),
          env: request.get('env'),
          domain: request.get('domain'),
        })
      }
      catch (error) {
        return response.json({
          success: false,
          message: error instanceof Error ? error.message : 'Deployment preview input is invalid.',
        }, { status: 422 })
      }

      try {
        return {
          success: true,
          plan: await runDeploymentPreview(previewArgs),
          message: 'Deployment preview generated.',
        }
      }
      catch (error) {
        return dashboardOperationalError(error, 'Deployment preview could not be generated.', 'CreateDeployment.preview', 500)
      }
    }

    const confirmed = booleanValue(request.get('confirmed'))
    if (!confirmed) {
      return response.json({
        success: false,
        confirmationRequired: true,
        message: 'Deployment confirmation is required.',
      }, { status: 409 })
    }

    let args: string[]
    try {
      args = deploymentCommandArgs({
        environment: request.get('environment'),
        env: request.get('env'),
        domain: request.get('domain'),
      })
    }
    catch (error) {
      return response.json({
        success: false,
        message: error instanceof Error ? error.message : 'Deployment input is invalid.',
      }, { status: 422 })
    }

    if (deploymentStarting || activeDeploymentPid !== null) {
      return response.json({
        success: false,
        message: 'A deployment is already running. Wait for it to finish before starting another.',
      }, { status: 409 })
    }

    deploymentStarting = true
    let deployment: Awaited<ReturnType<typeof Deployment.create>>
    const startedAt = Date.now()
    try {
      deployment = await Deployment.create({
        commitHash: gitValue(['rev-parse', '--short=12', 'HEAD']),
        commitMessage: gitValue(['log', '-1', '--pretty=%s']),
        branch: gitValue(['branch', '--show-current']),
        status: 'running',
        environment: args[2],
        author: gitValue(['log', '-1', '--pretty=%an <%ae>']),
      })
    }
    catch (error) {
      deploymentStarting = false
      return dashboardOperationalError(error, 'Deployment record could not be created.', 'CreateDeployment.record', 500)
    }

    let child: ReturnType<typeof Bun.spawn>
    let timedOut = false
    let killTimer: ReturnType<typeof setTimeout> | null = null
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null
    try {
      child = Bun.spawn([join(process.cwd(), 'buddy'), ...args], {
        cwd: process.cwd(),
        stdout: 'inherit',
        stderr: 'inherit',
        detached: process.platform !== 'win32',
      })
      activeDeploymentPid = child.pid
      deploymentStarting = false
      child.unref()

      killTimer = setTimeout(() => {
        timedOut = true
        killProcessGroup(child.pid, 'SIGTERM')
        forceKillTimer = setTimeout(() => {
          killProcessGroup(child.pid, 'SIGKILL')
        }, 5_000)
        forceKillTimer.unref?.()
      }, DEPLOYMENT_MAX_DURATION_MS)
      killTimer.unref?.()
    }
    catch (error) {
      deploymentStarting = false
      if (killTimer)
        clearTimeout(killTimer)
      if (forceKillTimer)
        clearTimeout(forceKillTimer)
      try {
        await deployment.update({
          status: 'failed',
          duration: 0,
          errorLog: 'Deployment process could not be started.',
        })
      }
      catch (updateError) {
        dashboardOperationalIssue(updateError, 'Deployment failure status could not be recorded.', 'CreateDeployment.failureRecord')
      }
      return dashboardOperationalError(error, 'Deployment process could not be started.', 'CreateDeployment.process', 500)
    }

    const actor = await request.user().catch(() => null)
    console.info('[dashboard/deployments] deployment started', {
      actorId: actor?.id ?? 'local',
      deploymentId: (deployment as { id?: unknown }).id ?? null,
      environment: args[2],
      pid: child.pid,
    })

    void child.exited
      .then(async (exitCode) => {
        await deployment.update({
          status: !timedOut && exitCode === 0 ? 'success' : 'failed',
          duration: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
          errorLog: timedOut
            ? `buddy deploy timed out after ${Math.round(DEPLOYMENT_MAX_DURATION_MS / 60_000)} minutes`
            : exitCode === 0
              ? ''
              : `buddy deploy exited with code ${exitCode}`,
        })
      })
      .catch((error) => {
        dashboardOperationalIssue(error, 'Deployment completion could not be recorded.', 'CreateDeployment.completionRecord')
      })
      .finally(() => {
        if (killTimer)
          clearTimeout(killTimer)
        if (forceKillTimer)
          clearTimeout(forceKillTimer)
        if (activeDeploymentPid === child.pid)
          activeDeploymentPid = null
      })

    return {
      success: true,
      pid: child.pid,
      command: ['./buddy', ...args],
      deployment: deployment.toJSON(),
      message: 'Deployment started.',
    }
  },
})
