import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log, onUnknownSubcommand } from "@stacksjs/cli"

/**
 * Options accepted by `buddy completion` (stacksjs/stacks#1875 T-7).
 * Was `any` — replaced with an explicit shape so a future flag addition
 * forces a type-check rather than silently extending an `any`.
 */
interface CompletionCommandOptions {
  /** Shell flavour to emit script for. Mirrored from the positional arg. */
  shell?: string
}

export function completion(buddy: CLI): void {
  const descriptions = {
    completion: 'Generate shell completion scripts',
    shell: 'Shell type (bash, zsh, fish)',
  }

  buddy
    .command('completion [shell]', descriptions.completion)
    .option('-s, --shell [shell]', descriptions.shell)
    .example('buddy completion bash')
    .example('buddy completion zsh')
    .example('buddy completion fish')
    .example('buddy completion bash > /usr/local/etc/bash_completion.d/buddy')
    .action(async (shell: string, options: CompletionCommandOptions) => {
      log.debug('Running `buddy completion` ...', options)

      const targetShell = shell || options.shell || 'bash'

      // Get all commands from buddy. `buddy.commands` is the cac CLI
      // instance's command registry — typed as `Command[]` upstream
      // but the import surface in @stacksjs/types narrows to the
      // shape we actually consume.
      const commands = buddy.commands || []
      const seen = new Set<string>()
      const entries: Array<{ name: string, description: string }> = []

      for (const cmd of commands as Array<{ name?: string, namespace?: string, description?: string }>) {
        if (!cmd.name || cmd.name.includes('*'))
          continue

        const fullName = cmd.namespace ? `${cmd.namespace}:${cmd.name}` : cmd.name
        if (seen.has(fullName))
          continue

        seen.add(fullName)
        entries.push({
          name: fullName,
          description: (cmd.description || `${fullName} command`).replace(/\s+/g, ' ').trim(),
        })
      }

      entries.sort((a, b) => a.name.localeCompare(b.name))
      const commandNames = entries.map(entry => entry.name)

      switch (targetShell) {
        case 'bash':
          console.log(generateBashCompletion(commandNames))
          break
        case 'zsh':
          console.log(generateZshCompletion(entries))
          break
        case 'fish':
          console.log(generateFishCompletion(entries))
          break
        default:
          console.error(`Unknown shell: ${targetShell}`)
          console.error('Supported shells: bash, zsh, fish')
          process.exit(1)
      }
    })

  onUnknownSubcommand(buddy, "completion")
}

function generateBashCompletion(commands: string[]): string {
  return `# buddy completion for bash

_buddy_completion() {
    local cur prev commands
    COMPREPLY=()
    cur="\${COMP_WORDS[COMP_CWORD]}"
    prev="\${COMP_WORDS[COMP_CWORD-1]}"

    commands="${commands.join(' ')}"

    # Complete command names
    if [ $COMP_CWORD -eq 1 ]; then
        COMPREPLY=( $(compgen -W "$commands" -- "$cur") )
        return 0
    fi

    # Complete global flags
    case "$prev" in
        buddy|*)
            COMPREPLY=( $(compgen -W "--help --version --verbose --quiet --debug --no-interaction --env" -- "$cur") )
            return 0
            ;;
    esac
}

complete -F _buddy_completion buddy

# Installation:
# To install this completion script, save it to:
# - Linux: /etc/bash_completion.d/buddy or ~/.bash_completion
# - macOS: /usr/local/etc/bash_completion.d/buddy
#
# Then reload your shell or run: source ~/.bashrc
`
}

function generateZshCompletion(commands: Array<{ name: string, description: string }>): string {
  const escapeZsh = (value: string) => value.replace(/'/g, '\'"\'"\'')
  const commandList = commands
    .map(({ name, description }) => `    '${escapeZsh(name.replace(/:/g, '\\:'))}:${escapeZsh(description)}'`)
    .join('\n')

  return `#compdef buddy

# buddy completion for zsh

_buddy() {
    local -a commands
    commands=(
${commandList}
    )

    local -a global_flags
    global_flags=(
        '--help[Display help message]'
        '--version[Display version number]'
        '--verbose[Enable verbose output]'
        '--quiet[Suppress non-essential output]'
        '--debug[Enable debug mode]'
        '--no-interaction[Do not ask interactive questions]'
        '--env[Target environment]:environment:'
    )

    _arguments -C \\
        '1: :->command' \\
        '*::arg:->args' \\
        $global_flags

    case $state in
        command)
            _describe 'buddy command' commands
            ;;
        *)
            # Add subcommand-specific completions here if needed
            ;;
    esac
}

_buddy "$@"

# Installation:
# Save this file to a directory in your $fpath, for example:
# ~/.zsh/completions/_buddy
#
# Then add to your ~/.zshrc:
# fpath=(~/.zsh/completions $fpath)
# autoload -Uz compinit && compinit
`
}

function generateFishCompletion(commands: Array<{ name: string, description: string }>): string {
  const escapeFish = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const commandCompletions = commands.map(({ name, description }) =>
    `complete -c buddy -n "__fish_use_subcommand" -a "${escapeFish(name)}" -d "${escapeFish(description)}"`
  ).join('\n')

  return `# buddy completion for fish

# Remove old completions
complete -c buddy -e

# Command completions
${commandCompletions}

# Global flag completions
complete -c buddy -l help -d "Display help message"
complete -c buddy -l version -d "Display version number"
complete -c buddy -s v -l verbose -d "Enable verbose output"
complete -c buddy -s q -l quiet -d "Suppress non-essential output"
complete -c buddy -l debug -d "Enable debug mode"
complete -c buddy -s n -l no-interaction -d "Do not ask interactive questions"
complete -c buddy -l env -d "Target environment" -r

# Installation:
# Save this file to:
# ~/.config/fish/completions/buddy.fish
#
# Fish will automatically load it on startup
`
}
