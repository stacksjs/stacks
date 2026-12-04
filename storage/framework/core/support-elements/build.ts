import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { buildComponentLibrary } from '@stacksjs/stx'
import { intro, outro } from '../build/src'

const dir = import.meta.dir
const distDir = resolve(dir, 'dist')
const { startTime } = await intro({ dir })

await rm(distDir, { recursive: true, force: true })

const result = await buildComponentLibrary({
  inputDir: resolve(dir, 'src/components'),
  outputDir: distDir,
  prefix: 'hq-support',
  components: [
    { file: 'help-search.stx' },
    { file: 'launcher.stx' },
    { file: 'messenger.stx' },
    { file: 'ticket-form.stx' },
    { file: 'ticket-status.stx' },
  ],
  progressive: true,
  manifest: true,
  declarations: true,
  css: true,
  bundle: true,
  minify: true,
  sourcemap: false,
})

if (result.components.length !== 5)
  throw new Error(`Expected 5 support elements, built ${result.components.length}`)

const loaderBuild = await Bun.build({
  entrypoints: [resolve(dir, 'src/functions/loader.ts')],
  outdir: distDir,
  format: 'esm',
  target: 'browser',
  minify: true,
  define: {
    SUPPORT_ELEMENT_MODULE: JSON.stringify('./bundle.js'),
  },
})

if (!loaderBuild.success) {
  const detail = loaderBuild.logs.map(entry => entry.message).join('\n')
  throw new Error(`Failed to bundle support-elements loader:\n${detail}`)
}

const loaderTypes = `export declare const supportLayoutCss: string
export interface SupportBootOptions {
  endpoint?: string
  project: string
  sessionToken?: string
  locale?: string
  nonce?: string
  mount?: HTMLElement
  inline?: boolean
  launcherLabel?: string
  externalLauncher?: HTMLElement
  resumeAnonymousSession?: boolean
}
export interface SupportUpdateOptions {
  sessionToken?: string
  locale?: string
}
export interface SupportControllerOptions {
  container?: HTMLElement
  inline?: boolean
}
export interface SupportController {
  boot: (options: SupportBootOptions) => Promise<void>
  open: (trigger?: HTMLElement) => void
  close: () => void
  update: (options: SupportUpdateOptions) => Promise<void>
  track: (event: string, attributes?: Record<string, unknown>) => Promise<{ id: string, accepted: boolean }>
  shutdown: () => void
  on: (name: string, listener: EventListener) => () => void
  addEventListener: EventTarget['addEventListener']
  removeEventListener: EventTarget['removeEventListener']
}
export declare function createSupport(controllerOptions?: SupportControllerOptions): SupportController
export declare const support: SupportController
export default support
`

await Bun.write(resolve(distDir, 'loader.d.ts'), loaderTypes)

await outro({ dir, startTime, result: { errors: [], warnings: [] } })
