import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { defineCommand, prompts } from '@stacksjs/cli'
import { declaredEnvironments } from '../declared-environments'
import { writeEnvFileEntries } from '../env-entries'
import { accessPasswordProblem, createAccessLink, generateAccessPassword, linkLifetime, listEnvironmentProtection, protectedEnvironmentName, protectionEnvFile } from '../protect'

/**
 * `buddy protect` and `buddy protect:link`.
 *
 * The password lives in the environment's own env file, so the next deploy
 * carries it. What asks for it is the server (`@stacksjs/router`), and the
 * gateway for what no Stacks server answers (`../deploy-protection`).
 */

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

async function requestedEnvironment(args: readonly unknown[], option: unknown): Promise<string | undefined> {
  const given = args.flat().find(value => typeof value === 'string') ?? option
  if (given === undefined || given === '')
    return undefined

  const environment = protectedEnvironmentName(given, await declaredEnvironments())
  if (!environment)
    fail(`'${String(given)}' is not an environment name.`)
  return environment
}

async function project(): Promise<{ directory: string, required?: boolean | readonly (string | undefined)[] }> {
  const { projectPath } = await import('@stacksjs/path')
  const { config, overridesReady } = await import('@stacksjs/config')
  await overridesReady.catch(() => {})
  return { directory: projectPath(), required: config.security?.passwordProtection?.required }
}

function takesEffect(environment: string, file: string): string {
  return file === '.env' || environment === 'development'
    ? 'Restart the server to apply it.'
    : `It applies on the next deploy: buddy deploy ${environment}`
}

async function choosePassword(fromStdin: boolean): Promise<{ password: string, generated: boolean }> {
  if (fromStdin) {
    if (process.stdin.isTTY)
      fail('--stdin needs a pipe or file redirection. Nothing was changed.')
    const password = (await Bun.stdin.text()).trim()
    const problem = accessPasswordProblem(password)
    if (problem)
      fail(`${problem} Nothing was changed.`)
    return { password, generated: false }
  }

  const typed = process.stdin.isTTY
    ? (await prompts.password({
        message: 'Password (leave empty to generate one):',
        validate: (value: string) => value.trim() ? accessPasswordProblem(value) ?? true : true,
      })).trim()
    : ''
  return typed ? { password: typed, generated: false } : { password: generateAccessPassword(), generated: true }
}

const protectEnvironment = defineCommand({
  name: 'protect [environment]',
  description: 'Put a password in front of any environment, production included, or show which ones have one',
  options: {
    '--off': { description: 'Remove the password', default: false },
    '--stdin': { description: 'Read the password from piped standard input', default: false },
    '--username <name>': 'The user name HTTP Basic clients must send (any is accepted by default)',
  },
  examples: [
    'buddy protect',
    'buddy protect staging',
    'buddy protect production --stdin < password.txt',
    'buddy protect staging --off',
  ],
  handle: async (options, ...args) => {
    const flags = options as { off?: boolean, stdin?: boolean, username?: string, env?: string }
    const environment = await requestedEnvironment(args, flags.env)
    const { directory, required } = await project()

    if (!environment) {
      const environments = listEnvironmentProtection(directory, required)
      if (environments.length === 0)
        console.log('This project has no environment files yet.')
      const width = Math.max(0, ...environments.map(entry => entry.environment.length))

      for (const entry of environments) {
        const state = entry.hasPassword ? 'password' : entry.required ? 'MISSING (config/security.ts requires one)' : 'public'
        console.log(`  ${entry.environment.padEnd(width)}  ${state}`)
      }

      console.log('\nSet a password with: buddy protect <environment>')
      process.exit(0)
    }

    const file = protectionEnvFile(environment, directory)

    try {
      if (flags.off) {
        const current = listEnvironmentProtection(directory, required).find(entry => entry.file === file)

        if (!current?.hasPassword) {
          console.log(`${environment} has no password in ${file}.`)
          process.exit(0)
        }

        await writeEnvFileEntries({ APP_ACCESS_PASSWORD: '' }, directory, file)
        console.log(`Removed the ${environment} password from ${file}. ${takesEffect(environment, file)}`)
        if (current.required)
          console.log('config/security.ts still requires one here, so nothing is served and the deploy is refused until that changes.')
        process.exit(0)
      }

      const { password, generated } = await choosePassword(flags.stdin === true)
      await writeEnvFileEntries({
        APP_ACCESS_PASSWORD: password,
        ...(flags.username ? { APP_ACCESS_USERNAME: flags.username } : {}),
      }, directory, file)
      console.log(`${environment} is password protected (${file}). ${takesEffect(environment, file)}`)
      if (generated)
        console.log(`\n  ${password}\n`)
      console.log(`Share it without the password: buddy protect:link ${environment}`)
    }
    catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }

    process.exit(0)
  },
})

const shareLink = defineCommand({
  name: 'protect:link [environment]',
  description: 'Print a link that opens a password protected environment until it expires',
  options: {
    '--expires <time>': { description: 'How long the link works: 90m, 12h, 7d, 2w', default: '7d' },
    '--path <path>': { description: 'The page it opens', default: '/' },
    '--url <url>': 'The address of the environment, when it is not the APP_URL in its env file',
  },
  examples: ['buddy protect:link staging', 'buddy protect:link staging --expires 12h --path /pricing'],
  handle: async (options, ...args) => {
    const flags = options as { expires?: string, path?: string, url?: string, env?: string }
    const environment = await requestedEnvironment(args, flags.env)
    if (!environment)
      fail('Name the environment, for example: buddy protect:link staging')
    const { directory } = await project()

    try {
      const expiresIn = linkLifetime(String(flags.expires ?? '7d'))
      console.log(createAccessLink({ environment, directory, expiresIn, path: flags.path, url: flags.url }))
      console.error(`Works until ${new Date(Date.now() + expiresIn * 1000).toLocaleString()}. A new password ends it sooner.`)
    }
    catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }

    process.exit(0)
  },
})

export function protect(buddy: CLI): void {
  protectEnvironment(buddy)
  shareLink(buddy)
}
