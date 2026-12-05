import { $ } from 'bun'
import process from 'node:process'
import { italic, parseOptions, print } from '@stacksjs/cli'
import { Action } from '@stacksjs/enums'
import { log } from '@stacksjs/logging'
import { path as p } from '@stacksjs/path'
import { writeFile } from '@stacksjs/storage'
import { ExitCode } from '@stacksjs/types'
import { upgradeToolPreview } from './tool-preview'

/**
 * Add `buddy` to the Oh My Zsh `plugins=(...)` line in `.zshrc` while
 * preserving any non-comment prefix before `plugins=(`.
 */
export function updateZshrcPlugins(data: string): { updated: string, changed: boolean, found: boolean } {
  const pluginLineRegex = /^((?!#).*?)plugins=\(([^)]+)\)/m // ensure it's not a comment
  const match = data.match(pluginLineRegex)
  if (!match)
    return { updated: data, changed: false, found: false }

  const prefix = match[1] ?? ''
  const plugins = match[2]?.split(/\s+/).filter(Boolean)
  if (!plugins)
    return { updated: data, changed: false, found: false }

  if (plugins.includes('buddy'))
    return { updated: data, changed: false, found: true }

  plugins.push('buddy')
  const formattedPlugins = plugins.map(plugin => plugin.trim()).join('\n    ')
  const newPluginLine = `${prefix}plugins=(\n    ${formattedPlugins}\n)`
  return {
    updated: data.replace(pluginLineRegex, () => newPluginLine),
    changed: true,
    found: true,
  }
}

async function runUpgradeShell(): Promise<void> {
  const options = parseOptions()
  if (options.dryRun) {
    print(upgradeToolPreview(Action.UpgradeShell))
    process.exit(ExitCode.Success)
  }

  const homePath = (await $`echo $HOME`.text()).trim()
  const zshrcPath = p.join(homePath, '.zshrc')
  const pluginPath = p.shellPath('src/buddy.plugin.zsh')
  const customPath = p.join(homePath, '.oh-my-zsh/custom/plugins/buddy/')

  log.info(`Setting up Oh My Zsh via ${zshrcPath}...`)
  $.cwd(p.dirname(zshrcPath))
  const data = await $`cat ${p.basename(zshrcPath)}`.text()

  const result = updateZshrcPlugins(data)

  if (result.found) {
    if (result.changed) {
      await writeFile(zshrcPath, result.updated)

      // need to copy plugin to ~/.oh-my-zsh/custom/plugins
      log.info(`Copying buddy zsh plugin ${pluginPath} to ${customPath}...`)

      // Through Bun's shell, which escapes each interpolated path. runCommand
      // splits a string on whitespace, so a home directory with a space in it
      // turned these into operations on the wrong paths.
      await $`mkdir -p ${customPath}`
      await $`cp -rf ${pluginPath} ${customPath}`

      log.success('Copied buddy zsh plugin')
    }
    else {
      log.info('Buddy is already set up') // in other words, it is integrated in their shell
      log.info('Ensuring `buddy` is updated...')
      await $`mkdir -p ${customPath}`
      await $`cp -rf ${pluginPath} ${customPath}`
      log.success('Updated buddy zsh plugin to latest version')
    }
  }

  log.success('Oh My Zsh Setup Complete')
  log.info(italic('To see changes reflect, you may need to open a new terminal window'))

  // if using the vscode terminal, show the message
  if (process.env.TERM_PROGRAM === 'vscode')
    log.info('⌘⇧P terminal.create.new.terminal')
}

if (import.meta.main) {
  await runUpgradeShell()
}
