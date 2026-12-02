import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * stx plugin exposing `@stacksjs/components`' ui library (<Sidebar>,
 * <Button>, …) to tag resolution in every Stacks stx server — the
 * dashboard uses it for the macOS-style web sidebar.
 *
 * The library ships its .stx sources in the package, so the installed
 * copy must match the package whose controllers the app imports. Merely
 * having a development checkout on this machine must never replace those
 * templates. `STX_COMPONENTS_DIR` selects a source directory explicitly.
 */
const candidates = [
  process.env.STX_COMPONENTS_DIR,
  join(process.cwd(), 'node_modules/@stacksjs/components/src/ui'),
].filter((dir): dir is string => Boolean(dir))

const library = candidates.find(dir => existsSync(dir)) ?? candidates[candidates.length - 1]

/**
 * Component directories contributed by installed packages.
 *
 * Wrapped on its own rather than left to the plugin loader's catch. stx wraps
 * plugin loading in `try { … } catch { console.warn(…) }`, so an exception
 * raised here would drop the WHOLE plugin - and this plugin is what supplies
 * the dashboard's sidebar. Degrading to "no package components" keeps the
 * library and the framework defaults working.
 *
 * `@stacksjs/config` is imported for the resolution rather than re-implemented,
 * because it carries the guard that refuses a path escaping the package.
 */
function packageDirs(): string[] {
  try {
    // eslint-disable-next-line ts/no-require-imports
    const { packageComponentRoots } = require('@stacksjs/config')
    return packageComponentRoots().map((root: { dir: string }) => root.dir)
  }
  catch {
    return []
  }
}

export default {
  /*
   * Not `@stacksjs/components`, which is the library's own plugin name. stx
   * treats a plugin with that name as the component package itself, so every
   * directory listed below - the framework's first - became a "package"
   * directory, and on a native screen the shared names (`Button`, `Checkbox`,
   * `Switch`, `TextInput`, `Image`, `Video`) resolved to the framework's web
   * components instead of the library's native-safe ones: four unrenderable
   * diagnostics per `<Button>` (stacksjs/stacks#3213). Under its own name the
   * list below is precedence and nothing more, and the library's own plugin,
   * which stx loads by itself, is the one that answers for the shared names.
   */
  name: '@stacksjs/defaults/components',
  /*
   * Order is the precedence, because stx searches this list and takes the
   * first match.
   *
   * The library comes first, so an app's `<Button>`, `<Dropdown>` or `<Tabs>`
   * is the documented `@stacksjs/components` one. The framework's tree was
   * listed above it (stacksjs/stacks#2927), and since tag lookup walks
   * subdirectories, the dashboard's own `Dashboard/UI/Button.stx` and its
   * siblings answered for every app view: buttons ignored the app's design
   * tokens, and the library's `<Dropdown>` / `<Tabs>` markup rendered empty
   * against the dashboard's different props (stacksjs/stacks#3592).
   *
   * The dashboard keeps its own: every dashboard component that uses one of
   * those names `@import`s it from `Dashboard/UI` explicitly, and an import
   * outranks this list. The dashboard servers also search the dashboard
   * directory ahead of every plugin.
   *
   * The framework's components still come before any other package's, so an
   * installed package stays purely ADDITIVE: a package shipping its own
   * `Button.stx` is used where nothing else defines `<Button />`, and cannot
   * quietly replace the framework's or the library's.
   */
  components: [
    library,
    // Relative to this file, which is what stx resolves plugin entries against.
    'resources/components',
    ...packageDirs(),
  ],
}
