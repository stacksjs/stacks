/**
 * `buddy make:auth`: scaffold a complete, customizable authentication flow into
 * the app, auto-configure auth routes, and wire auth navigation into the
 * starter views (just like classic Laravel `make:auth`).
 *
 * Copies and scaffolds to the paths the framework reads before its defaults:
 *
 * - pages to `resources/views/<path>.stx` (`login`, `register`,
 *   `forgot-password`, `password/reset/[token]`, plus a protected `home.stx`),
 *   with `login.stx` and `register.stx` defaulting their post-auth redirect to
 *   `/home`;
 * - components to `resources/components/<path>.stx` (the auth forms plus a
 *   clean `AuthNav.stx` header bar);
 * - actions to `app/Actions/<folder>/<name>.ts`, with helper modules they
 *   import by relative path copied along;
 * - auto-configures `STACKS_DEFAULT_ROUTES=auth` in `.env` / `.env.example`
 *   when the app does not mount the admin dashboard (such as `--minimal` apps);
 * - auto-updates the starter `resources/views/layouts/default.stx` (to mount
 *   `<AuthNav />`) and `resources/views/index.stx` (to surface `/login` and
 *   `/register` links and an auth customization step).
 *
 * A file the app already has is kept unless `force` is set, and view/env
 * updates are idempotent so running `buddy make:auth` again is always safe.
 */

import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { carryRelativeImports } from './commands/publish'
import { locateDefaultStx, pointImportsAtDefaults } from './publish-stx'

/** The sign-in pages copied from framework defaults, by their path under `resources/views`. */
export const AUTH_PAGES = ['login', 'register', 'forgot-password', 'password/reset/[token]'] as const

/**
 * The components those pages render, by their path under
 * `resources/components`. Each page is a thin wrapper: `login.stx` renders
 * `LoginDashboard`, which signs in and redirects, around `Login`, the form
 * itself, inside the shared `AuthCard`. Copying the pages alone would leave
 * nothing that changes the form.
 */
export const AUTH_COMPONENTS = [
  'Dashboard/Auth/AuthCard',
  'Dashboard/Auth/Login',
  'Dashboard/Auth/TwoFactorLogin',
  'Dashboard/Auth/LoginDashboard',
  'Dashboard/Auth/Register',
  'Dashboard/Auth/RegisterDashboard',
  'Dashboard/Auth/ForgotPassword',
  'Dashboard/Auth/ForgotPasswordDashboard',
  'Dashboard/Auth/ResetPassword',
  'Dashboard/Auth/ResetPasswordDashboard',
] as const

/** Starter STX files generated directly by `buddy make:auth` (unless `--api`). */
export const AUTH_STARTER_FILES = [
  'resources/components/AuthNav.stx',
  'resources/views/home.stx',
] as const

/** The actions those pages post to, by the path the default routes name. */
export const AUTH_ACTIONS = [
  'Auth/LoginAction',
  'Auth/VerifyTwoFactorLoginAction',
  'Auth/RegisterAction',
  'Auth/LogoutAction',
  'Password/SendPasswordResetEmailAction',
  'Password/VerifyResetTokenAction',
  'Password/PasswordResetAction',
] as const

export interface MakeAuthOptions {
  projectRoot: string
  /** The framework defaults tree, `path.frameworkPath('defaults')`. */
  defaultsRoot: string
  /** Copy the actions only, for an app that has its own front end. */
  api?: boolean
  /** Overwrite files the app already has. */
  force?: boolean
  /** Say what would be written, and write nothing. */
  dryRun?: boolean
}

export interface MakeAuthResult {
  /** Files written (or, in a dry run, that would be), relative to the project. */
  written: string[]
  /** Files the app already had, left as they are. */
  kept: string[]
  /** Helper modules copied because a written action imports them. */
  carried: string[]
  /** Existing starter views updated in place (layout navbar, welcome links). */
  updated: string[]
  /** Environment/config files updated to enable auth routes automatically. */
  configured: string[]
  /** Files the set names that this version of the framework does not ship. */
  missing: string[]
}

const AUTH_NAV_TEMPLATE = `<script server>
import { config } from '@stacksjs/config'

const appName = config.app.name || 'My App'
</script>

<script client>
import { useAuth } from '@stacksjs/defaults/functions/auth'

const { checkAuthentication, isAuthenticated, logout, user } = useAuth()
const isSigningOut = state(false)
const authReady = state(false)

const displayName = derived(() => user.value?.name || user.value?.email || 'Account')

onMount(async () => {
  try {
    await checkAuthentication()
  }
  finally {
    authReady.set(true)
  }
})

async function handleLogout(): Promise<void> {
  if (isSigningOut()) return
  isSigningOut.set(true)
  try {
    await logout()
    navigate('/', { replace: true, reload: true })
  }
  finally {
    isSigningOut.set(false)
  }
}
</script>

<header class="bg-white/80 dark:bg-neutral-950/80 border-b border-neutral-200 dark:border-neutral-800 backdrop-blur">
  <nav
    aria-label="Primary"
    class="flex items-center justify-between mx-auto px-6 h-14 max-w-4xl"
  >
    <a
      href="/"
      class="font-semibold text-neutral-900 tracking-tight dark:text-neutral-100"
    >{{ appName }}</a>

    <div
      :show="authReady() && isAuthenticated.value"
      x-no-cloak
      class="flex gap-4 items-center text-sm"
    >
      <a
        href="/home"
        class="text-neutral-600 dark:text-neutral-300 hover:text-neutral-900 dark:hover:text-white"
      >Home</a>
      <span class="hidden sm:inline text-neutral-500 dark:text-neutral-400">{{ displayName() }}</span>
      <button
        type="button"
        :disabled="isSigningOut()"
        @click="handleLogout"
        class="px-3 py-1.5 font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 border border-neutral-300 rounded-md dark:border-neutral-700 disabled:opacity-50 transition-colors"
      >
        {{ isSigningOut() ? 'Signing out...' : 'Log out' }}
      </button>
    </div>

    <div
      :show="!authReady() || !isAuthenticated.value"
      class="flex gap-3 items-center text-sm"
    >
      <a
        href="/login"
        class="px-3 py-1.5 font-medium text-neutral-700 dark:text-neutral-200 hover:text-neutral-900 dark:hover:text-white"
      >Log in</a>
      <a
        href="/register"
        class="px-3 py-1.5 font-medium text-white dark:text-neutral-900 bg-neutral-900 dark:bg-white hover:bg-neutral-800 dark:hover:bg-neutral-100 rounded-md transition-colors"
      >Register</a>
    </div>
  </nav>
</header>
`

const HOME_VIEW_TEMPLATE = `@extends('default')
@section('content')
<script server>
import { config } from '@stacksjs/config'

const appName = config.app.name || 'My App'
</script>

<script client>
import { useAuth } from '@stacksjs/defaults/functions/auth'

const { checkAuthentication, isAuthenticated, logout, user } = useAuth()
const isChecking = state(true)
const isSigningOut = state(false)

const userName = derived(() => user.value?.name || user.value?.email || 'there')
const userEmail = derived(() => user.value?.email || '')

onMount(async () => {
  try {
    const ok = await checkAuthentication()
    if (!ok) {
      navigate('/login?next=/home', { replace: true })
      return
    }
  }
  finally {
    isChecking.set(false)
  }
})

async function handleLogout(): Promise<void> {
  if (isSigningOut()) return
  isSigningOut.set(true)
  try {
    await logout()
    navigate('/', { replace: true, reload: true })
  }
  finally {
    isSigningOut.set(false)
  }
}
</script>

<div class="mx-auto px-6 py-16 max-w-2xl">
  <div
    :show="isChecking()"
    class="text-neutral-500 text-sm dark:text-neutral-400"
  >
    Checking your session...
  </div>

  <div
    :show="!isChecking() && isAuthenticated.value"
    x-no-cloak
    class="p-8 bg-white dark:bg-neutral-900 border border-neutral-200 rounded-xl dark:border-neutral-800 shadow-sm"
  >
    <p class="font-medium text-emerald-600 text-sm dark:text-emerald-400">You are logged in</p>
    <h1 class="mt-2 font-semibold text-3xl tracking-tight">Welcome back, {{ userName() }}</h1>
    <p class="mt-3 text-neutral-600 text-sm dark:text-neutral-300">
      Signed in to <span class="font-medium">{{ appName }}</span>
      <span
        :show="Boolean(userEmail())"
        x-no-cloak
      > as <code class="px-1.5 py-0.5 bg-neutral-100 dark:bg-neutral-800 rounded">{{ userEmail() }}</code></span>.
    </p>

    <div class="flex flex-wrap gap-3 mt-8">
      <a
        href="/"
        class="px-4 py-2 font-medium text-neutral-700 text-sm dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 border border-neutral-300 rounded-lg dark:border-neutral-700 transition-colors"
      >Back to welcome</a>
      <button
        type="button"
        :disabled="isSigningOut()"
        @click="handleLogout"
        class="px-4 py-2 font-medium text-sm text-white dark:text-neutral-900 bg-neutral-900 dark:bg-white hover:bg-neutral-800 dark:hover:bg-neutral-100 rounded-lg disabled:opacity-50 transition-colors"
      >
        {{ isSigningOut() ? 'Signing out...' : 'Sign out' }}
      </button>
    </div>
  </div>
</div>
@endsection
`

const AUTH_ROUTES_ENV_COMMENT = '# Mount the login/register/token routes without the admin dashboard.'

/**
 * Ensure `STACKS_DEFAULT_ROUTES` mounts the `auth` bundle in `.env` and
 * `.env.example` when the app does not enable the dashboard bundle (or when
 * `STACKS_DEFAULT_ROUTES` is set explicitly without `auth`).
 */
async function configureAuthRoutesEnv(projectRoot: string, dryRun: boolean): Promise<string[]> {
  const changed: string[] = []
  const dashboardConfigPath = join(projectRoot, 'config/dashboard.ts')
  let dashboardEnabled = false

  if (existsSync(dashboardConfigPath)) {
    const raw = await readFile(dashboardConfigPath, 'utf-8')
    dashboardEnabled = !/\benabled\s*:\s*false\b/.test(raw)
  }

  for (const name of ['.env.example', '.env']) {
    const file = join(projectRoot, name)
    if (!existsSync(file))
      continue

    const contents = await readFile(file, 'utf-8')
    const match = contents.match(/^(\s*STACKS_DEFAULT_ROUTES\s*=\s*)(.*)$/m)

    if (match) {
      const value = (match[2] ?? '').trim().replace(/^['"]|['"]$/g, '')
      const bundles = value.split(',').map(b => b.trim().toLowerCase()).filter(Boolean)
      if (bundles.includes('auth') || bundles.includes('*') || bundles.includes('all'))
        continue

      const nextValue = bundles.length > 0 ? `${value},auth` : 'auth'
      const updated = contents.replace(/^(\s*STACKS_DEFAULT_ROUTES\s*=\s*).*$/m, `$1${nextValue}`)

      if (updated !== contents) {
        if (!dryRun)
          await writeFile(file, updated)
        changed.push(name)
      }
      continue
    }

    if (dashboardEnabled)
      continue

    if (!dryRun)
      await writeFile(file, `${contents.replace(/\n*$/, '\n')}\n${AUTH_ROUTES_ENV_COMMENT}\nSTACKS_DEFAULT_ROUTES=auth\n`)
    changed.push(name)
  }

  return changed
}

/** Inject `default-redirect="/home"` onto `<LoginDashboard ...>` / `<RegisterDashboard ...>` in copied auth pages. */
function injectHomeRedirect(pageName: string, code: string): string {
  if (pageName === 'login' && code.includes('<LoginDashboard') && !code.includes('default-redirect='))
    return code.replace('<LoginDashboard ', '<LoginDashboard default-redirect="/home" ')
  if (pageName === 'register' && code.includes('<RegisterDashboard') && !code.includes('default-redirect='))
    return code.replace('<RegisterDashboard ', '<RegisterDashboard default-redirect="/home" ')

  return code
}

/** Wire `<AuthNav />` into the starter `resources/views/layouts/default.stx` if not already present. */
async function updateDefaultLayout(projectRoot: string, dryRun: boolean): Promise<boolean> {
  const layoutPath = join(projectRoot, 'resources/views/layouts/default.stx')
  if (!existsSync(layoutPath))
    return false

  const raw = await readFile(layoutPath, 'utf-8')
  if (raw.includes('<AuthNav') || raw.includes('AuthNav'))
    return false

  const mainPattern = /^([ \t]*)<main\b/m
  const match = raw.match(mainPattern)
  if (!match)
    return false

  const indent = match[1] ?? '    '
  const updated = raw.replace(mainPattern, `${indent}<AuthNav />\n${indent}<main`)
  if (updated === raw)
    return false

  if (!dryRun)
    await writeFile(layoutPath, updated)
  return true
}

/** Add auth links and a customization step to the starter `resources/views/index.stx` if it is still the default welcome page. */
async function updateDefaultIndexView(projectRoot: string, dryRun: boolean): Promise<boolean> {
  const indexPath = join(projectRoot, 'resources/views/index.stx')
  if (!existsSync(indexPath))
    return false

  const raw = await readFile(indexPath, 'utf-8')
  if (raw.includes('/login') || raw.includes('resources/views/login.stx'))
    return false

  let updated = raw

  // 1. Add an auth step to the starter `nextSteps` list when present.
  const nextStepsStep = "  { icon: 'i-hugeicons-lock-password', title: 'Customize authentication', path: 'resources/views/login.stx' },\n"
  const nextStepsEnd = /(const nextSteps = \[[\s\S]*?)(\n\])/
  if (nextStepsEnd.test(updated))
    updated = updated.replace(nextStepsEnd, `$1\n${nextStepsStep.trimEnd()}$2`)

  // 2. Add Sign in / Register links right before the `nextSteps` list on the starter page.
  const authCtaBlock = `  <div class="flex flex-wrap gap-3 mt-6">
    <a
      href="/login"
      class="px-4 py-2 font-medium text-sm text-white dark:text-neutral-900 bg-neutral-900 dark:bg-white hover:bg-neutral-800 dark:hover:bg-neutral-100 rounded-lg transition-colors"
    >Log in</a>
    <a
      href="/register"
      class="px-4 py-2 font-medium text-neutral-700 text-sm dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 border border-neutral-300 rounded-lg dark:border-neutral-700 transition-colors"
    >Create account</a>
  </div>\n\n`
  if (updated.includes('  <ul class="mt-10'))
    updated = updated.replace('  <ul class="mt-10', `${authCtaBlock}  <ul class="mt-10`)

  if (updated === raw)
    return false

  if (!dryRun)
    await writeFile(indexPath, updated)
  return true
}

export async function makeAuth(options: MakeAuthOptions): Promise<MakeAuthResult> {
  // Resolved once, so the paths this reports agree with the ones
  // carryRelativeImports returns, which are real paths: on macOS a project
  // under /var or /tmp is really under /private.
  const projectRoot = realpathSync(options.projectRoot)
  const { defaultsRoot } = options
  const dryRun = options.dryRun === true
  const result: MakeAuthResult = { written: [], kept: [], carried: [], updated: [], configured: [], missing: [] }
  const rel = (file: string): string => relative(projectRoot, file)
  const seen = new Set<string>()

  if (!options.api) {
    const templates = [
      ...AUTH_PAGES.map(name => ({ kind: 'view' as const, name, expected: `resources/views/${name}.stx` })),
      ...AUTH_COMPONENTS.map(name => ({ kind: 'component' as const, name, expected: `resources/components/${name}.stx` })),
    ]

    for (const { kind, name, expected } of templates) {
      const found = locateDefaultStx(kind, name, defaultsRoot, projectRoot)

      if (!found.ok) {
        result.missing.push(expected)
        continue
      }

      if (existsSync(found.target) && !options.force) {
        result.kept.push(rel(found.target))
        continue
      }

      result.written.push(rel(found.target))
      if (dryRun)
        continue

      const { code: pointed } = pointImportsAtDefaults(await readFile(found.source, 'utf-8'), found.source, defaultsRoot)
      const code = kind === 'view' ? injectHomeRedirect(name, pointed) : pointed
      mkdirSync(dirname(found.target), { recursive: true })
      await writeFile(found.target, code)
    }

    const starters: Array<{ path: string, content: string }> = [
      { path: 'resources/components/AuthNav.stx', content: AUTH_NAV_TEMPLATE },
      { path: 'resources/views/home.stx', content: HOME_VIEW_TEMPLATE },
    ]

    for (const starter of starters) {
      const target = join(projectRoot, starter.path)

      if (existsSync(target) && !options.force) {
        result.kept.push(starter.path)
        continue
      }

      result.written.push(starter.path)
      if (dryRun)
        continue

      mkdirSync(dirname(target), { recursive: true })
      await writeFile(target, starter.content)
    }
  }

  for (const action of AUTH_ACTIONS) {
    const source = join(defaultsRoot, 'app/Actions', `${action}.ts`)
    const target = join(projectRoot, 'app/Actions', `${action}.ts`)

    if (!existsSync(source)) {
      result.missing.push(rel(target))
      continue
    }

    if (existsSync(target) && !options.force) {
      result.kept.push(rel(target))
      continue
    }

    result.written.push(rel(target))
    if (dryRun)
      continue

    mkdirSync(dirname(target), { recursive: true })
    await copyFile(source, target)

    for (const file of await carryRelativeImports(source, target, seen, projectRoot)) {
      if (!result.carried.includes(rel(file)))
        result.carried.push(rel(file))
    }
  }

  // Auto-configure auth routes in .env / .env.example (important for --minimal apps).
  result.configured.push(...await configureAuthRoutesEnv(projectRoot, dryRun))

  // Wire AuthNav into the starter layout and add login/register links to the starter welcome page.
  if (!options.api) {
    if (await updateDefaultLayout(projectRoot, dryRun))
      result.updated.push('resources/views/layouts/default.stx')
    if (await updateDefaultIndexView(projectRoot, dryRun))
      result.updated.push('resources/views/index.stx')
  }

  return result
}
