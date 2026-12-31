import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'

/**
 * Reactive Permissions API.
 *
 * @param permissionName - Name of the permission to query
 */
export function usePermission(
  permissionName: PermissionName,
): { state: Ref<PermissionState>, isSupported: Ref<boolean> } {
  const isSupported = ref(typeof navigator !== 'undefined' && 'permissions' in navigator)
  const state = ref<PermissionState>('prompt') as Ref<PermissionState>

  if (!isSupported.value)
    return { state, isSupported }

  let permissionStatus: PermissionStatus | null = null
  let handler: (() => void) | null = null
  let disposed = false

  try {
    onUnmounted(() => {
      disposed = true
      if (permissionStatus && handler)
        permissionStatus.removeEventListener('change', handler)
      permissionStatus = null
      handler = null
    })
  }
  catch {
    // Not in a component context
  }

  navigator.permissions.query({ name: permissionName }).then((status) => {
    if (disposed)
      return

    permissionStatus = status
    state.value = status.state

    handler = (): void => {
      state.value = status.state
    }

    status.addEventListener('change', handler)
  }).catch(() => {
    // Permission query may fail
  })

  return { state, isSupported }
}
