import type {
  CemDeclarationKind,
  CemMemberKind,
  CemModuleKind,
  FontDisplay,
  FontEntry,
  FontFormat,
  FontStyle,
  FontWeight,
  FrameworkOnboardingResult,
  GeneratedAdapterPackage,
  PageSequenceItem,
  PaginatorVariant,
  UiAdapterFramework,
} from '../src/index'
import { describe, expect, test } from 'bun:test'
import {
  buildPageSequence,
  generateReactPackage,
  generateSveltePackage,
  paginatorVariant,
  renderFontHead,
  scaffoldReactIntegration,
  scaffoldSvelteIntegration,
} from '../src/index'

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
function assertType<T extends true>(_value?: T): void {}

describe('@stacksjs/ui type contracts', () => {
  test('narrows font descriptors and accepts readonly font arrays', () => {
    assertType<Same<FontFormat, 'woff2' | 'woff' | 'truetype' | 'opentype'>>(true)
    assertType<Same<FontStyle, 'normal' | 'italic' | 'oblique'>>(true)
    assertType<Same<FontDisplay, 'auto' | 'swap' | 'block' | 'fallback' | 'optional'>>(true)

    const fonts = [
      { family: 'Inter', src: '/fonts/inter.woff2', format: 'woff2', weight: 'bold', style: 'normal', display: 'swap' },
    ] as const satisfies readonly FontEntry[]
    const head = renderFontHead(fonts)
    expect(head).toContain('font/woff2')

    const w: FontWeight = 600
    void w

    // @ts-expect-error invalid font format
    const badFormat: FontFormat = 'eot'
    // @ts-expect-error invalid font display
    const badDisplay: FontDisplay = 'instant'
    void [badFormat, badDisplay]
  })

  test('narrows pagination helpers and framework adapter package outputs', () => {
    const seq = buildPageSequence(5, 12)
    assertType<Same<typeof seq, PageSequenceItem[]>>(true)
    expect(seq).toContain('…')

    const variant = paginatorVariant({ current_page: 1, last_page: 4, total: 40 })
    assertType<Same<typeof variant, PaginatorVariant>>(true)
    expect(variant).toBe('full')

    const manifest = { schemaVersion: '1.0.0', modules: [] } as const
    const reactPkg = generateReactPackage(manifest)
    const sveltePkg = generateSveltePackage(manifest)
    assertType<Same<typeof reactPkg, GeneratedAdapterPackage<'react'>>>(true)
    assertType<Same<typeof sveltePkg, GeneratedAdapterPackage<'svelte'>>>(true)
    assertType<Same<typeof reactPkg.framework, 'react'>>(true)
    assertType<Same<typeof sveltePkg.framework, 'svelte'>>(true)

    assertType<Same<Awaited<ReturnType<typeof scaffoldReactIntegration>>, FrameworkOnboardingResult<'react'>>>(true)
    assertType<Same<Awaited<ReturnType<typeof scaffoldSvelteIntegration>>, FrameworkOnboardingResult<'svelte'>>>(true)

    const memberKind: CemMemberKind = 'field'
    const declKind: CemDeclarationKind = 'class'
    const modKind: CemModuleKind = 'javascript-module'
    void [memberKind, declKind, modKind]

    // @ts-expect-error invalid framework literal
    const badFramework: UiAdapterFramework = 'angular'
    // @ts-expect-error invalid paginator variant
    const badVariant: PaginatorVariant = 'offset'
    void [badFramework, badVariant]
  })
})
