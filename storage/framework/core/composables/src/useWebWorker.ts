import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'

export interface UseWebWorkerReturn<TData = unknown, TPost = unknown> {
  data: Ref<TData | null>
  post: (message: TPost) => void
  terminate: () => void
  worker: Ref<Worker | undefined>
}

/**
 * Reactive Web Worker.
 */
export function useWebWorker<TData = unknown, TPost = unknown>(url: string | URL, workerOptions?: WorkerOptions): UseWebWorkerReturn<TData, TPost> {
  const data = ref<TData | null>(null)
  const worker = ref<Worker | undefined>(undefined)

  if (typeof Worker !== 'undefined') {
    const w = new Worker(url, workerOptions)
    worker.value = w

    w.onmessage = (e: MessageEvent) => {
      data.value = e.data as TData
    }

    try {
      onUnmounted(() => w.terminate())
    }
    catch {
      // Not in a component context
    }
  }

  function post(message: TPost): void {
    worker.value?.postMessage(message)
  }

  function terminate(): void {
    worker.value?.terminate()
    worker.value = undefined
  }

  return { data, post, terminate, worker }
}

/**
 * Run a function in a Web Worker via inline blob.
 */
export function useWebWorkerFn<T extends (...args: never[]) => unknown>(
  fn: T,
): {
    workerFn: (...args: Parameters<T>) => Promise<ReturnType<T>>
    terminate: () => void
  } {
  const activeWorkers = new Set<Worker>()

  function createWorker(): { worker: Worker, url: string } {
    const blob = new Blob(
      [`self.onmessage = function(e) { self.postMessage((${fn.toString()})(...e.data)); }`],
      { type: 'text/javascript' },
    )
    const url = URL.createObjectURL(blob)
    return { worker: new Worker(url), url }
  }

  function workerFn(...args: Parameters<T>): Promise<ReturnType<T>> {
    return new Promise((resolve, reject) => {
      if (typeof Worker === 'undefined') {
        // Fallback: run on main thread
        try {
          resolve(fn(...args) as ReturnType<T>)
        }
        catch (e) {
          reject(e)
        }

        return
      }

      const { worker, url } = createWorker()
      activeWorkers.add(worker)
      const cleanup = (): void => {
        activeWorkers.delete(worker)
        worker.terminate()
        URL.revokeObjectURL(url)
      }
      worker.onmessage = (e: MessageEvent) => {
        cleanup()
        resolve(e.data as ReturnType<T>)
      }
      worker.onerror = (e) => {
        cleanup()
        reject(e)
      }
      worker.postMessage(args)
    })
  }

  function terminate(): void {
    for (const worker of activeWorkers)
      worker.terminate()
    activeWorkers.clear()
  }

  try {
    onUnmounted(() => terminate())
  }
  catch {
    // Not in a component context
  }

  return { workerFn, terminate }
}
