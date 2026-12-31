import { join } from 'node:path'
import { frameworkExternal, intro, outro, transpilePackage } from '../build/src'
import { version } from './package.json'
import { generateNativeTemplates } from './scripts/native-templates'
import { CLI_SHEBANG } from './src/runtime-flags'

generateNativeTemplates()

const { startTime } = await intro({
  dir: import.meta.dir,
})

// Transpile file-by-file rather than bundling. The CLI lazy-loads its
// commands through a name→path map (`import(cmd.path)` in lazy-commands.ts):
// Bun's bundler can't follow a variable dynamic import, so a 2-entrypoint
// bundle emitted only cli.js + index.js and every command except the
// statically-imported `setup` was missing from dist — `buddy deploy` (and dev,
// build, …) failed with "Command not found" for node_modules consumers.
// Transpiling every src file to a matching dist file makes the lazy imports
// resolve to their sibling `dist/commands/*.js`.
await transpilePackage({
  dir: import.meta.dir,
  external: frameworkExternal(['ts-security-crypto', 'bun-query-builder'], import.meta.dir),
})

// The per-file transpiler strips import attributes. Bundle the tray module so
// the stx template is embedded as text for both packages and compiled CLIs.
const trayResult = await Bun.build({
  entrypoints: [join(import.meta.dir, 'src/tray/run.ts')],
  outdir: join(import.meta.dir, 'dist/tray'),
  target: 'bun',
  external: frameworkExternal(['./api'], import.meta.dir),
})

if (!trayResult.success) {
  const details = trayResult.logs?.map(entry => entry.message).filter(Boolean).join('\n') || 'unknown tray build error'
  throw new Error(`[buddy/build] Tray Bun.build failed:\n${details}`)
}

// Update the package.json workspace:* references to the specific version
const packageJsonPath = join(import.meta.dir, 'package.json')
const packageJson = await Bun.file(packageJsonPath).json()
let updated = false

// Find all workspace:* dependencies in the main package.json and update them to use the current version
for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
  if (!packageJson[section])
    continue

  for (const [dep, depVersion] of Object.entries(packageJson[section])) {
    // Update all workspace:* references to use the current version
    if (depVersion === 'workspace:*') {
      packageJson[section][dep] = `^${version}`
      updated = true
      console.log(`Updated ${dep} from 'workspace:*' to '^${version}'`)
    }
  }
}

// Write the updated package.json back to the file.
//
// Only write when a reference actually changed, and keep the trailing newline
// the file is committed with. The unconditional `JSON.stringify` write stripped
// that newline on every build, so a plain `bun run build` left package.json
// showing as modified in `git status` - a stray diff to revert by hand each
// time, or to accidentally commit.
if (updated)
  await Bun.write(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`)

// Ensure the published CLI entry starts with a shebang so it is directly
// executable (npm marks bin files executable when they begin with one).
// The transpiler drops any shebang from source, so re-add it post-build. It
// starts Bun without the config of the directory it is typed in: see
// `src/runtime-flags.ts`.
const cliPath = join(import.meta.dir, 'dist/cli.js')
const cliSource = await Bun.file(cliPath).text()
const cliBody = cliSource.startsWith('#!') ? cliSource.slice(cliSource.indexOf('\n') + 1) : cliSource
await Bun.write(cliPath, `${CLI_SHEBANG}\n${cliBody}`)

await outro({
  dir: import.meta.dir,
  startTime,
  result: { errors: [], warnings: [] },
})
