import { dashboardApi } from './dashboard-api'

/**
 * The project switcher's client.
 *
 * A dashboard serves one project. The other projects on the machine each have
 * a dashboard of their own, at their own address, and switching is going
 * there. These calls reach the dev dashboard's own `/__buddy/` routes
 * (`core/actions/src/dev/dashboard-projects.ts`), which know the machine's
 * project list and can bring another project's dashboard up.
 */

export interface SwitcherProject {
  id: string
  name: string
  /** As a person would write it: `~/Code/shop`. */
  path: string
  current: boolean
  /** Whether a dashboard for it is up right now. */
  running: boolean
  url: string | null
}

export interface SwitcherListing {
  current: SwitcherProject
  projects: SwitcherProject[]
  /** How often an open page should report in, or null when it need not. */
  keepAliveMs: number | null
}

export function fetchProjects(signal?: AbortSignal): Promise<SwitcherListing> {
  return dashboardApi<SwitcherListing>('/__buddy/projects', { signal })
}

/**
 * Bring a project's dashboard up and return its address. Resolves once it is
 * answering, which takes a few seconds the first time.
 */
export async function openProject(id: string): Promise<string> {
  const { url } = await dashboardApi<{ url: string }>('/__buddy/projects/open', { method: 'POST', body: { id } })
  return url
}

/** Put the project at `path` on the machine's list. */
export async function addProject(path: string): Promise<SwitcherProject> {
  const { project } = await dashboardApi<{ project: Pick<SwitcherProject, 'id' | 'name' | 'path'> }>('/__buddy/projects/add', { method: 'POST', body: { path } })
  return { ...project, current: false, running: false, url: null }
}

/**
 * Go to another project's dashboard. Its home page, not the page the user is
 * on: a record, a setting or a whole section here may not exist there.
 */
export function goToProject(url: string): void {
  const parsed = new URL('/', url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error('Project dashboard URL must use http or https.')
  window.location.assign(parsed.href)
}

export interface KeepAliveOptions {
  /** Called once the server fails consecutive health pings. */
  onOffline?: (consecutiveFailures: number) => void
  /** Called when a ping succeeds after being offline. */
  onOnline?: () => void
  /** Consecutive failed pings before reporting offline (defaults to 2). */
  failureThreshold?: number
}

/**
 * Report in every `everyMs` until the returned function is called. A no-op
 * when the server does not ask for it.
 */
export function keepAlive(everyMs: number | null, options: KeepAliveOptions = {}): () => void {
  if (!everyMs || everyMs <= 0)
    return () => {}

  const threshold = Math.max(1, options.failureThreshold ?? 2)
  let consecutiveFailures = 0
  let offline = false
  let stopped = false

  const ping = (): void => {
    if (stopped || (typeof document !== 'undefined' && document.hidden))
      return
    void fetch('/__buddy/alive', { credentials: 'same-origin' })
      .then((res) => {
        if (stopped)
          return
        if (res.ok) {
          const wasOffline = offline
          consecutiveFailures = 0
          offline = false
          if (wasOffline)
            options.onOnline?.()
          return
        }
        consecutiveFailures++
        if (consecutiveFailures >= threshold) {
          offline = true
          options.onOffline?.(consecutiveFailures)
        }
      })
      .catch(() => {
        if (stopped)
          return
        consecutiveFailures++
        if (consecutiveFailures >= threshold) {
          offline = true
          options.onOffline?.(consecutiveFailures)
        }
      })
  }

  const timer = setInterval(ping, everyMs)
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && !document.hidden)
      ping()
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function')
    document.addEventListener('visibilitychange', onVisibilityChange)

  return () => {
    stopped = true
    clearInterval(timer)
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function')
      document.removeEventListener('visibilitychange', onVisibilityChange)
  }
}

/**
 * Where a project lives: the folder that holds it. Its own name is already on
 * the line above, and in a narrow menu the end of a long path is what gets cut
 * off, which is the only part that tells two projects apart.
 */
export function projectLocation(path: string): string {
  const cut = path.lastIndexOf('/')
  return cut > 0 ? path.slice(0, cut) : path
}

/** The projects whose name or path contains every word typed. */
export function filterProjects(projects: SwitcherProject[], query: string): SwitcherProject[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0)
    return projects

  return projects.filter((project) => {
    const haystack = `${project.name} ${project.path}`.toLowerCase()
    return words.every(word => haystack.includes(word))
  })
}
