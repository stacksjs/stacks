/**
 * React (#1251) and Svelte (#1277) UI Component Adapters for Stacks
 *
 * Stacks compiles `.stx` components into standard Custom Elements accompanied
 * by a Custom Elements Manifest (`custom-elements.json`). This module turns
 * any Stacks Custom Elements Manifest into:
 * - Typed React 18/19 wrapper components + JSX intrinsic element declarations
 * - Typed Svelte 5 wrapper components + `svelteHTML.IntrinsicElements` types
 * - Zero-config framework onboarding files so React and Svelte apps consume
 *   Stacks components natively without hand-written wrappers.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

// ============================================================================
// Custom Elements Manifest Types
// ============================================================================

export type UiAdapterFramework = 'react' | 'svelte'
// eslint-disable-next-line ts/no-empty-object-type
export type CemMemberKind = 'field' | 'method' | (string & {})
// eslint-disable-next-line ts/no-empty-object-type
export type CemDeclarationKind = 'class' | 'mixin' | 'function' | 'variable' | (string & {})
// eslint-disable-next-line ts/no-empty-object-type
export type CemModuleKind = 'javascript-module' | (string & {})

export interface CemType {
  readonly text?: string
}

export interface CemMember {
  readonly kind?: CemMemberKind
  readonly name: string
  readonly type?: CemType
  readonly default?: string
  readonly attribute?: string
  readonly reflects?: boolean
  readonly description?: string
}

export interface CemEvent {
  readonly name: string
  readonly type?: CemType
  readonly description?: string
}

export interface CemSlot {
  readonly name: string
  readonly description?: string
}

export interface CemDeclaration {
  readonly kind?: CemDeclarationKind
  readonly name: string
  readonly customElement?: boolean
  readonly tagName?: string
  readonly description?: string
  readonly members?: readonly CemMember[]
  readonly events?: readonly CemEvent[]
  readonly slots?: readonly CemSlot[]
  readonly cssProperties?: ReadonlyArray<{ readonly name: string, readonly default?: string }>
}

export interface CemModule {
  readonly kind?: CemModuleKind
  readonly path: string
  readonly declarations?: readonly CemDeclaration[]
}

export interface CustomElementsManifest {
  readonly schemaVersion: string
  readonly modules: readonly CemModule[]
}

export interface UiComponentProp {
  readonly name: string
  readonly attribute: string
  readonly type: string
  readonly reflects: boolean
  readonly defaultValue?: string
}

export interface UiComponentEvent {
  readonly name: string
  readonly handlerProp: string
  readonly type: string
}

export interface UiComponentDescriptor {
  readonly className: string
  readonly tagName: string
  readonly modulePath: string
  readonly props: readonly UiComponentProp[]
  readonly events: readonly UiComponentEvent[]
  readonly slots: readonly string[]
}

export interface FrameworkAdapterOptions {
  /** Import specifier for the element registration bundle (e.g. `'@stacksjs/components/bundle'`). */
  readonly elementsImport?: string
  /** Optional prefix stripped or kept for generated wrapper names (defaults to keeping `className`). */
  readonly componentPrefix?: string
}

export interface GeneratedAdapterPackage<TFramework extends UiAdapterFramework = UiAdapterFramework> {
  readonly framework: TFramework
  readonly components: readonly string[]
  readonly files: Readonly<Record<string, string>>
}

export interface WrittenAdapterReport {
  readonly outDir: string
  readonly files: ReadonlyArray<{ readonly path: string, readonly bytes: number, readonly sha256: string }>
}

// ============================================================================
// Parsing & Naming Helpers
// ============================================================================

const TAG_NAME_RE = /^[a-z][a-z0-9._-]*-[a-z0-9._-]*$/
const IDENT_RE = /^[A-Z][A-Za-z0-9_]*$/
const SAFE_TYPE_RE = /^[A-Za-z0-9_<>,[\]{}:;|&?'"`\s.()-]+$/

function toPascalCase(input: string): string {
  return input
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

function sanitizeTypeText(typeText: string | undefined, fallback = 'unknown'): string {
  const trimmed = typeText?.trim()
  if (!trimmed || trimmed.length > 160 || !SAFE_TYPE_RE.test(trimmed))
    return fallback

  return trimmed
}

function toEventHandlerProp(eventName: string): string {
  return `on${toPascalCase(eventName)}`
}

/**
 * Parse a standard Custom Elements Manifest v1 (`custom-elements.json`) into
 * normalized component descriptors usable by React and Svelte generators.
 */
export function parseCustomElementsManifest(
  manifestInput: string | CustomElementsManifest,
): UiComponentDescriptor[] {
  const parsed: unknown = typeof manifestInput === 'string' ? JSON.parse(manifestInput) : manifestInput
  if (!parsed || typeof parsed !== 'object')
    throw new Error('Custom Elements Manifest must be an object or JSON string')

  const manifest = parsed as Partial<CustomElementsManifest>
  if (!Array.isArray(manifest.modules))
    throw new Error('Custom Elements Manifest must contain a modules array')

  const descriptors: UiComponentDescriptor[] = []
  const seenTags = new Set<string>()

  for (const mod of manifest.modules) {
    if (!mod || !Array.isArray(mod.declarations)) continue

    for (const decl of mod.declarations) {
      if (!decl || !decl.customElement || !decl.tagName) continue
      if (!TAG_NAME_RE.test(decl.tagName))
        throw new Error(`Invalid custom element tagName "${decl.tagName}"`)
      if (seenTags.has(decl.tagName)) continue

      seenTags.add(decl.tagName)

      const rawName = decl.name?.trim() || toPascalCase(decl.tagName)
      const className = IDENT_RE.test(rawName) ? rawName : toPascalCase(rawName)

      const props: UiComponentProp[] = []
      const seenProps = new Set<string>()

      for (const member of decl.members ?? []) {
        if (member.kind && member.kind !== 'field') continue
        if (!member.name || seenProps.has(member.name)) continue

        seenProps.add(member.name)
        props.push({
          name: member.name,
          attribute: member.attribute || member.name,
          type: sanitizeTypeText(member.type?.text, 'string'),
          reflects: Boolean(member.reflects),
          ...(member.default !== undefined ? { defaultValue: member.default } : {}),
        })
      }

      const events: UiComponentEvent[] = []
      const seenEvents = new Set<string>()

      for (const ev of decl.events ?? []) {
        if (!ev.name || seenEvents.has(ev.name)) continue

        seenEvents.add(ev.name)
        events.push({
          name: ev.name,
          handlerProp: toEventHandlerProp(ev.name),
          type: sanitizeTypeText(ev.type?.text, 'CustomEvent<unknown>'),
        })
      }

      const slots = (decl.slots ?? []).map((s: CemSlot) => s.name ?? '')
      descriptors.push({
        className,
        tagName: decl.tagName,
        modulePath: mod.path,
        props,
        events,
        slots,
      })
    }
  }

  return descriptors.sort((a, b) => a.tagName.localeCompare(b.tagName))
}

function wrapperName(descriptor: UiComponentDescriptor, options: FrameworkAdapterOptions): string {
  const prefix = options.componentPrefix?.trim() || ''
  return `${prefix}${descriptor.className}`
}

// ============================================================================
// React Adapter Generator (#1251)
// ============================================================================

export function generateReactComponent(
  descriptor: UiComponentDescriptor,
  options: FrameworkAdapterOptions = {},
): string {
  const name = wrapperName(descriptor, options)
  const elementsImport = options.elementsImport ?? '@stacksjs/components/bundle'

  const propFields = descriptor.props.map(prop => `  ${JSON.stringify(prop.name)}?: ${prop.type}`)
  const eventFields = descriptor.events.map(ev => `  ${ev.handlerProp}?: (event: ${ev.type}) => void`)
  const propNames = descriptor.props.map(p => p.name)
  const eventBindings = descriptor.events.map(ev => `    [${JSON.stringify(ev.name)}, props.${ev.handlerProp}]`)

  const lines: string[] = [
    `import type { CSSProperties, ForwardedRef, ReactNode } from 'react'`,
    `import { createElement, forwardRef, useEffect, useRef } from 'react'`,
    `import ${JSON.stringify(elementsImport)}`,
    '',
    `export interface ${name}Props {`,
    ...propFields,
    ...eventFields,
    '  className?: string',
    '  style?: CSSProperties',
    '  slot?: string',
    '  children?: ReactNode',
    '}',
    '',
    `export const ${name} = forwardRef<HTMLElement, ${name}Props>(function ${name}(props, forwardedRef: ForwardedRef<HTMLElement>) {`,
    '  const innerRef = useRef<HTMLElement | null>(null)',
    '',
    '  const setRef = (node: HTMLElement | null): void => {',
    '    innerRef.current = node',
    '    if (typeof forwardedRef === \'function\') forwardedRef(node)',
    '    else if (forwardedRef) forwardedRef.current = node',
    '  }',
    '',
  ]

  if (descriptor.events.length > 0) {
    lines.push(
      '  useEffect(() => {',
      '    const el = innerRef.current',
      '    if (!el) return',
      '    const listeners: Array<[string, ((event: Event) => void) | undefined]> = [',
      ...eventBindings.map(entry => `${entry} as [string, ((event: Event) => void) | undefined],`),
      '    ]',
      '    for (const [eventName, handler] of listeners) {',
      '      if (handler) el.addEventListener(eventName, handler)',
      '    }',
      '    return () => {',
      '      for (const [eventName, handler] of listeners) {',
      '        if (handler) el.removeEventListener(eventName, handler)',
      '      }',
      '    }',
      `  }, [${descriptor.events.map(ev => `props.${ev.handlerProp}`).join(', ')}])`,
      '',
    )
  }

  lines.push(
    '  const hostProps: Record<string, unknown> = {',
    '    ref: setRef,',
    '    ...(props.className !== undefined ? { class: props.className } : {}),',
    '    ...(props.style !== undefined ? { style: props.style } : {}),',
    '    ...(props.slot !== undefined ? { slot: props.slot } : {}),',
  )

  for (const prop of descriptor.props) {
    const attrKey = JSON.stringify(prop.attribute)
    const propAccess = `props[${JSON.stringify(prop.name)}]`

    if (prop.type === 'boolean') {
      lines.push(`    ...(${propAccess} ? { ${attrKey}: '' } : {}),`)
    }
    else {
      lines.push(`    ...(${propAccess} !== undefined ? { ${attrKey}: ${propAccess} } : {}),`)
    }
  }

  lines.push(
    '  }',
    '',
    `  // Preserve property values for non-reflected or complex fields (${propNames.length} declared).`,
    `  return createElement(${JSON.stringify(descriptor.tagName)}, hostProps, props.children)`,
    '})',
    '',
    `export default ${name}`,
    '',
  )

  return lines.join('\n')
}

export function generateReactDeclarations(descriptors: readonly UiComponentDescriptor[]): string {
  const entries = descriptors.map((desc) => {
    const props = desc.props.map(prop => `      ${JSON.stringify(prop.attribute)}?: ${prop.type}`)
    const events = desc.events.map(ev => `      ${ev.handlerProp}?: (event: ${ev.type}) => void`)
    return [
      `    ${JSON.stringify(desc.tagName)}: {`,
      ...props,
      ...events,
      '      class?: string',
      '      className?: string',
      '      slot?: string',
      '      children?: unknown',
      '    }',
    ].join('\n')
  })

  return [
    '// Generated by @stacksjs/ui for zero-config React JSX Custom Elements support (#1251).',
    'export {}',
    '',
    'declare global {',
    '  namespace JSX {',
    '    interface IntrinsicElements {',
    ...entries,
    '    }',
    '  }',
    '}',
    '',
  ].join('\n')
}

export function generateReactPackage(
  manifestInput: string | CustomElementsManifest,
  options: FrameworkAdapterOptions = {},
): GeneratedAdapterPackage<'react'> {
  const descriptors = parseCustomElementsManifest(manifestInput)
  const files: Record<string, string> = {}
  const exportLines: string[] = []
  const componentNames: string[] = []

  for (const desc of descriptors) {
    const name = wrapperName(desc, options)
    componentNames.push(name)
    files[`components/${name}.tsx`] = generateReactComponent(desc, options)
    exportLines.push(`export { ${name} } from './components/${name}'`)
    exportLines.push(`export type { ${name}Props } from './components/${name}'`)
  }

  files['index.ts'] = `${exportLines.join('\n')}\n`
  files['react-elements.d.ts'] = generateReactDeclarations(descriptors)

  return {
    framework: 'react',
    components: componentNames,
    files,
  }
}

// ============================================================================
// Svelte Adapter Generator (#1277)
// ============================================================================

export function generateSvelteComponent(
  descriptor: UiComponentDescriptor,
  options: FrameworkAdapterOptions = {},
): string {
  const elementsImport = options.elementsImport ?? '@stacksjs/components/bundle'
  const propFields = descriptor.props.map(prop => `    ${JSON.stringify(prop.name)}?: ${prop.type}`)
  const eventFields = descriptor.events.map(ev => `    ${ev.handlerProp}?: (event: ${ev.type}) => void`)
  const attrBindings = descriptor.props.map((prop) => {
    const access = `restProps[${JSON.stringify(prop.name)}]`
    return prop.type === 'boolean'
      ? `  ${prop.attribute}={${access} ? '' : undefined}`
      : `  ${prop.attribute}={${access}}`
  })

  const lines: string[] = [
    '<script lang="ts">',
    `  import ${JSON.stringify(elementsImport)}`,
    '  import type { Snippet } from \'svelte\'',
    '',
    '  interface Props {',
    ...propFields,
    ...eventFields,
    '    class?: string',
    '    slot?: string',
    '    children?: Snippet',
    '  }',
    '',
    '  const { children, ...restProps }: Props = $props()',
    '  let element: HTMLElement | undefined = $state()',
  ]

  if (descriptor.events.length > 0) {
    lines.push(
      '',
      '  $effect(() => {',
      '    if (!element) return',
      '    const listeners: Array<[string, ((event: Event) => void) | undefined]> = [',
      ...descriptor.events.map(ev => `      [${JSON.stringify(ev.name)}, restProps.${ev.handlerProp} as ((event: Event) => void) | undefined],`),
      '    ]',
      '    for (const [eventName, handler] of listeners) {',
      '      if (handler) element.addEventListener(eventName, handler)',
      '    }',
      '    return () => {',
      '      for (const [eventName, handler] of listeners) {',
      '        if (handler) element.removeEventListener(eventName, handler)',
      '      }',
      '    }',
      '  })',
    )
  }

  lines.push(
    '</script>',
    '',
    `<${descriptor.tagName}`,
    '  bind:this={element}',
    '  class={restProps.class}',
    '  slot={restProps.slot}',
    ...attrBindings,
    '>',
    '  {@render children?.()}',
    `</${descriptor.tagName}>`,
    '',
  )

  return lines.join('\n')
}

export function generateSvelteDeclarations(descriptors: readonly UiComponentDescriptor[]): string {
  const entries = descriptors.map((desc) => {
    const props = desc.props.map(prop => `      ${JSON.stringify(prop.attribute)}?: ${prop.type}`)
    const events = desc.events.map(ev => `      ${JSON.stringify(`on:${ev.name}`)}?: (event: ${ev.type}) => void`)
    return [
      `    ${JSON.stringify(desc.tagName)}: {`,
      ...props,
      ...events,
      '      class?: string',
      '      slot?: string',
      '    }',
    ].join('\n')
  })

  return [
    '// Generated by @stacksjs/ui for zero-config Svelte Custom Elements support (#1277).',
    'export {}',
    '',
    'declare namespace svelteHTML {',
    '  interface IntrinsicElements {',
    ...entries,
    '  }',
    '}',
    '',
  ].join('\n')
}

export function generateSveltePackage(
  manifestInput: string | CustomElementsManifest,
  options: FrameworkAdapterOptions = {},
): GeneratedAdapterPackage<'svelte'> {
  const descriptors = parseCustomElementsManifest(manifestInput)
  const files: Record<string, string> = {}
  const exportLines: string[] = []
  const componentNames: string[] = []

  for (const desc of descriptors) {
    const name = wrapperName(desc, options)
    componentNames.push(name)
    files[`components/${name}.svelte`] = generateSvelteComponent(desc, options)
    exportLines.push(`export { default as ${name} } from './components/${name}.svelte'`)
  }

  files['index.ts'] = `${exportLines.join('\n')}\n`
  files['svelte-elements.d.ts'] = generateSvelteDeclarations(descriptors)

  return {
    framework: 'svelte',
    components: componentNames,
    files,
  }
}

// ============================================================================
// Disk Emitter
// ============================================================================

export async function writeFrameworkAdapterPackage(
  pkg: GeneratedAdapterPackage,
  outDir: string,
): Promise<WrittenAdapterReport> {
  const root = resolve(outDir)
  await mkdir(root, { recursive: true })

  const written: Array<{ path: string, bytes: number, sha256: string }> = []

  for (const relPath of Object.keys(pkg.files).sort()) {
    const target = resolve(root, relPath)
    const rel = relative(root, target)
    if (!rel || rel.startsWith('..') || isAbsolute(rel))
      throw new Error(`Unsafe adapter output path: ${relPath}`)

    const content = pkg.files[relPath]!
    await mkdir(dirname(target), { recursive: true })
    const tmp = `${target}.${process.pid}.tmp`
    await writeFile(tmp, content, 'utf8')
    await rename(tmp, target)
    written.push({
      path: relPath,
      bytes: Buffer.byteLength(content, 'utf8'),
      sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
    })
  }

  return { outDir: root, files: written }
}

// ============================================================================
// Zero-Config Framework Onboarding (#1251 React, #1277 Svelte)
// ============================================================================

export interface FrameworkOnboardingOptions {
  /** Directory where the generated React or Svelte adapter package is written. */
  readonly outDir: string
  /** Optional path to a Stacks `custom-elements.json` manifest. */
  readonly manifestPath?: string
  /** Package name written to the adapter `package.json`. */
  readonly packageName?: string
  /** Package import specifier that registers the custom elements. */
  readonly elementsImport?: string
  /** Optional prefix for generated wrapper components. */
  readonly componentPrefix?: string
  /** Version written to the adapter `package.json`. */
  readonly version?: string
}

export interface FrameworkOnboardingResult<TFramework extends UiAdapterFramework = UiAdapterFramework> {
  readonly framework: TFramework
  readonly outDir: string
  readonly packageName: string
  readonly manifestUsed: string | null
  readonly components: readonly string[]
  readonly files: ReadonlyArray<{ path: string, bytes: number, sha256: string }>
}

async function scaffoldFrameworkIntegration<TFramework extends UiAdapterFramework>(
  framework: TFramework,
  options: FrameworkOnboardingOptions,
): Promise<FrameworkOnboardingResult<TFramework>> {
  const packageName = (options.packageName?.trim() || (framework === 'react' ? '@stacksjs/ui-react' : '@stacksjs/ui-svelte'))
  const elementsImport = options.elementsImport ?? '@stacksjs/components/bundle'
  const version = options.version ?? '0.1.0'

  const manifestUsed = options.manifestPath && existsSync(options.manifestPath)
    ? resolve(options.manifestPath)
    : null

  const adapterOptions: FrameworkAdapterOptions = {
    elementsImport,
    ...(options.componentPrefix ? { componentPrefix: options.componentPrefix } : {}),
  }

  let pkg: GeneratedAdapterPackage

  if (manifestUsed) {
    const raw = readFileSync(manifestUsed, 'utf8')
    pkg = framework === 'react'
      ? generateReactPackage(raw, adapterOptions)
      : generateSveltePackage(raw, adapterOptions)
  }
  else {
    pkg = {
      framework,
      components: [],
      files: framework === 'react'
        ? {
            'index.ts': `import ${JSON.stringify(elementsImport)}\nexport {}\n`,
            'react-elements.d.ts': generateReactDeclarations([]),
          }
        : {
            'index.ts': `import ${JSON.stringify(elementsImport)}\nexport {}\n`,
            'svelte-elements.d.ts': generateSvelteDeclarations([]),
          },
    }
  }

  const extraFiles: Record<string, string> = {}

  if (framework === 'react') {
    extraFiles['package.json'] = `${JSON.stringify({
      name: packageName,
      version,
      type: 'module',
      sideEffects: false,
      exports: {
        '.': {
          types: './index.ts',
          import: './index.ts',
        },
        './elements': {
          types: './react-elements.d.ts',
        },
      },
      peerDependencies: {
        react: '^18.0.0 || ^19.0.0',
      },
    }, null, 2)}\n`
    extraFiles['tsconfig.json'] = `${JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        jsx: 'react-jsx',
        strict: true,
        skipLibCheck: true,
      },
      include: ['**/*.ts', '**/*.tsx', 'react-elements.d.ts'],
    }, null, 2)}\n`
    extraFiles['README.md'] = [
      `# ${packageName}`,
      '',
      'Zero-config React 18/19 wrappers generated from your Stacks STX components.',
      '',
      '## Usage',
      '',
      '```tsx',
      `import { ${pkg.components[0] ?? 'StacksButton'} } from '${packageName}'`,
      '',
      'export function App() {',
      `  return <${pkg.components[0] ?? 'StacksButton'} />`,
      '}',
      '```',
      '',
      'Regenerate wrappers after updating your STX components with `buddy build:react`.',
      '',
    ].join('\n')
  }
  else {
    extraFiles['package.json'] = `${JSON.stringify({
      name: packageName,
      version,
      type: 'module',
      sideEffects: false,
      exports: {
        '.': {
          types: './index.ts',
          svelte: './index.ts',
          import: './index.ts',
        },
        './elements': {
          types: './svelte-elements.d.ts',
        },
      },
      peerDependencies: {
        svelte: '^5.0.0',
      },
    }, null, 2)}\n`
    extraFiles['tsconfig.json'] = `${JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        skipLibCheck: true,
      },
      include: ['**/*.ts', '**/*.svelte', 'svelte-elements.d.ts'],
    }, null, 2)}\n`
    extraFiles['README.md'] = [
      `# ${packageName}`,
      '',
      'Zero-config Svelte 5 wrappers generated from your Stacks STX components.',
      '',
      '## Usage',
      '',
      '```svelte',
      '<script lang="ts">',
      `  import { ${pkg.components[0] ?? 'StacksButton'} } from '${packageName}'`,
      '</script>',
      '',
      `<${pkg.components[0] ?? 'StacksButton'} />`,
      '```',
      '',
      'Regenerate wrappers after updating your STX components with `buddy build:svelte`.',
      '',
    ].join('\n')
  }

  const combined: GeneratedAdapterPackage = {
    framework,
    components: pkg.components,
    files: {
      ...pkg.files,
      ...extraFiles,
    },
  }

  const report = await writeFrameworkAdapterPackage(combined, options.outDir)
  return {
    framework,
    outDir: report.outDir,
    packageName,
    manifestUsed,
    components: pkg.components,
    files: report.files,
  }
}

export async function scaffoldReactIntegration(
  options: FrameworkOnboardingOptions,
): Promise<FrameworkOnboardingResult<'react'>> {
  return scaffoldFrameworkIntegration('react', options)
}

export async function scaffoldSvelteIntegration(
  options: FrameworkOnboardingOptions,
): Promise<FrameworkOnboardingResult<'svelte'>> {
  return scaffoldFrameworkIntegration('svelte', options)
}
