import { chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

/**
 * Craft is a bare executable, and to macOS a bare executable is not an app:
 * the Dock and the app switcher call it "craft", and every panel shares one
 * identity. So the panel's window runs from a small `.app` of its own, made
 * here from Craft and the panel's name and icon.
 */
export interface DashboardAppBundleOptions {
  /** The Craft executable to run. */
  binary: string
  /** What the Dock and the app menu call the panel. */
  name: string
  /** A square PNG. */
  icon?: string
  /** The directory the `.app` is made in. */
  directory: string
  /** Write `output`, a `.icns`, from a PNG. */
  makeIcns?: (png: string, output: string, scratch: string) => void
  /** Sign the finished `.app`. macOS stops a copied program at launch whose signature does not cover the app it is in. */
  sign?: (app: string) => void
}

const IDENTITY = 'panel.json'
/** Raised when the `.app` is put together differently, so one made before is made again. */
const LAYOUT = 1

/** `Acme & Co. Law` as part of a bundle identifier: `acme-co-law`. */
function identifierPart(name: string): string {
  return name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'app'
}

/** A name macOS takes for a file: no separators, and no leading dot. */
function fileName(name: string): string {
  return name.replace(/[/:\\\0]/g, '-').replace(/^\.+/, '').trim() || 'Dashboard'
}

const xml = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function dashboardAppPlist(name: string, hasIcon: boolean): string {
  const entries: Array<[string, string]> = [
    ['CFBundleName', name],
    ['CFBundleDisplayName', name],
    ['CFBundleIdentifier', `com.stacksjs.dashboard.${identifierPart(name)}`],
    ['CFBundleExecutable', 'dashboard'],
    ['CFBundlePackageType', 'APPL'],
    ['CFBundleShortVersionString', '1.0'],
    ['CFBundleVersion', '1'],
    ...(hasIcon ? [['CFBundleIconFile', 'AppIcon'] as [string, string]] : []),
  ]
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${entries.map(([key, value]) => `  <key>${key}</key>\n  <string>${xml(value)}</string>`).join('\n')}
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`
}

/** The first bytes of a Mac program: one architecture, or several in one file. */
const PROGRAM_MAGIC = new Set(['cffaedfe', 'cafebabe'])

/**
 * The program a command runs. Pantry puts a short script on the PATH that
 * finds the program from where the script is, so a copy of the script finds
 * nothing. Undefined for any other script.
 */
export function resolveCraftProgram(binary: string): string | undefined {
  let path = binary

  for (let hops = 0; hops < 4; hops++) {
    path = realpathSync(path)
    const head = Buffer.alloc(4)
    const file = openSync(path, 'r')

    try {
      readSync(file, head, 0, 4, 0)
    }
    finally {
      closeSync(file)
    }

    if (PROGRAM_MAGIC.has(head.toString('hex')))
      return path
    if (head.toString('latin1', 0, 2) !== '#!')
      return undefined

    const target = /^exec "\$d\/([^"$]+)" "\$@"$/m.exec(readFileSync(path, 'utf8'))?.[1]
    if (!target)
      return undefined

    path = resolve(dirname(path), target)
  }

  return undefined
}

const stamp = (path: string | undefined): string => {
  if (!path)
    return ''

  const { mtimeMs, size } = statSync(path)
  return `${path}:${mtimeMs}:${size}`
}

/**
 * The executable inside the panel's `.app`, made again only when Craft, the
 * name or the icon changed.
 */
export function prepareDashboardAppBundle(options: DashboardAppBundleOptions): string {
  const app = join(options.directory, `${fileName(options.name)}.app`)
  const executable = join(app, 'Contents', 'MacOS', 'dashboard')
  const identity = JSON.stringify({ layout: LAYOUT, name: options.name, binary: stamp(options.binary), icon: stamp(options.icon) })
  const recorded = join(app, 'Contents', 'Resources', IDENTITY)
  if (existsSync(executable) && existsSync(recorded) && readFileSync(recorded, 'utf8') === identity)
    return executable

  // Made beside the finished one and moved into place, so a launch that is
  // interrupted leaves no half of an app behind.
  const draft = join(options.directory, `.draft-${process.pid}.app`)
  const contents = join(draft, 'Contents')
  const resources = join(contents, 'Resources')
  rmSync(draft, { recursive: true, force: true })

  try {
    mkdirSync(join(contents, 'MacOS'), { recursive: true })
    mkdirSync(resources, { recursive: true })
    const target = join(contents, 'MacOS', 'dashboard')
    copyFileSync(options.binary, target, constants.COPYFILE_FICLONE)
    chmodSync(target, 0o755)
    if (options.icon && options.makeIcns)
      options.makeIcns(options.icon, join(resources, 'AppIcon.icns'), options.directory)
    writeFileSync(join(contents, 'Info.plist'), dashboardAppPlist(options.name, existsSync(join(resources, 'AppIcon.icns'))))
    writeFileSync(join(resources, IDENTITY), identity)
    options.sign?.(draft)
    rmSync(app, { recursive: true, force: true })
    renameSync(draft, app)
  }
  finally {
    rmSync(draft, { recursive: true, force: true })
  }

  return executable
}

/** Sign for this Mac only, keeping what Craft may do: its web view compiles JavaScript as it runs. */
function signLocally(app: string, program: string): void {
  const run = (args: string[]): string => {
    const result = Bun.spawnSync(['codesign', ...args], { stdout: 'pipe', stderr: 'pipe' })
    if (result.exitCode !== 0)
      throw new Error(result.stderr.toString().trim() || 'codesign failed')

    return result.stdout.toString()
  }

  const entitlements = `${app}.entitlements`

  try {
    writeFileSync(entitlements, run(['-d', '--entitlements', '-', '--xml', program]))
    const allowed = statSync(entitlements).size > 0 ? ['--entitlements', entitlements] : []
    run(['--force', '--timestamp=none', '--options', 'runtime', ...allowed, '--sign', '-', app])
  }
  finally {
    rmSync(entitlements, { force: true })
  }
}

/** The executable to open the window with: the one in the `.app` on a Mac, and Craft itself elsewhere or when that cannot be made. */
export async function dashboardWindowExecutable(options: Omit<DashboardAppBundleOptions, 'makeIcns' | 'sign'>, platform: string = process.platform): Promise<string> {
  if (platform !== 'darwin')
    return options.binary

  try {
    const program = resolveCraftProgram(options.binary)
    if (!program)
      return options.binary

    const { makeIcns } = await import('@stacksjs/desktop-build')
    return prepareDashboardAppBundle({ ...options, binary: program, makeIcns, sign: app => signLocally(app, program) })
  }
  catch (error) {
    console.warn(`  The window opens without its own Dock name: ${error instanceof Error ? error.message : error}`)
    return options.binary
  }
}
