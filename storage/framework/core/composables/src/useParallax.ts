import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { watchElementTarget } from './_dom-target'

export interface UseParallaxReturn {
  /** Horizontal tilt from -0.5 to 0.5 */
  tilt: Ref<number>
  /** Vertical roll from -0.5 to 0.5 */
  roll: Ref<number>
  /** Source type */
  source: Ref<'mouse' | 'deviceOrientation'>
}

export interface UseParallaxOptions {
  deviceOrientationTiltAdjust?: (value: number) => number
  deviceOrientationRollAdjust?: (value: number) => number
}

/**
 * Reactive parallax effect based on mouse position or device orientation.
 */
export function useParallax(
  target: ElementTarget<HTMLElement>,
  options: UseParallaxOptions = {},
): UseParallaxReturn {
  const tilt = ref(0)
  const roll = ref(0)
  const source = ref<'mouse' | 'deviceOrientation'>('mouse') as Ref<'mouse' | 'deviceOrientation'>

  if (typeof window === 'undefined')
    return { tilt, roll, source }

  watchElementTarget(target, (el) => {
    const mouseHandler = (e: MouseEvent): void => {
      const rect = el.getBoundingClientRect()
      const centerX = rect.left + rect.width / 2
      const centerY = rect.top + rect.height / 2

      tilt.value = rect.width > 0 ? ((e.clientX - centerX) / (rect.width / 2)) * 0.5 : 0
      roll.value = rect.height > 0 ? ((e.clientY - centerY) / (rect.height / 2)) * 0.5 : 0
      source.value = 'mouse'
    }

    const orientationHandler = (e: DeviceOrientationEvent): void => {
      if (e.gamma !== null && e.beta !== null) {
        const tiltVal = e.gamma / 90
        const rollVal = (e.beta - 45) / 90
        tilt.value = options.deviceOrientationTiltAdjust?.(tiltVal) ?? tiltVal * 0.5
        roll.value = options.deviceOrientationRollAdjust?.(rollVal) ?? rollVal * 0.5
        source.value = 'deviceOrientation'
      }
    }

    window.addEventListener('mousemove', mouseHandler, { passive: true })
    window.addEventListener('deviceorientation', orientationHandler, { passive: true })

    return () => {
      window.removeEventListener('mousemove', mouseHandler)
      window.removeEventListener('deviceorientation', orientationHandler)
    }
  })

  return { tilt, roll, source }
}
