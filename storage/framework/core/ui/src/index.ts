import { ui } from '@stacksjs/config'
import * as CssEngine from '@stacksjs/ts-css/engine'

export { CssEngine, ui }

// Web-font preload + @font-face helpers — used by stx layouts to
// eliminate the FOUT/CLS that hits when a page renders with the
// fallback font and then re-flows once the web font lands
// (stacksjs/stacks#283).
export {
  renderFontFaceCss,
  renderFontHead,
  renderFontPreloads,
} from './fonts'
export type { FontDisplay, FontEntry, FontFormat, FontStyle, FontWeight } from './fonts'

// Pagination view helpers — pure functions consumed by the
// <Pagination> stx component (defaults/resources/components/Pagination.stx).
// stacksjs/stacks#1909 P5.
export {
  buildPageSequence,
  paginatorVariant,
  urlForPage,
} from './pagination'
export type { PageSequenceItem, PaginatorVariant, PaginatorView } from './pagination'

// Zero-config React (#1251) and Svelte (#1277) component adapter generators
// built directly from Stacks Custom Elements Manifests (`custom-elements.json`).
export {
  generateReactComponent,
  generateReactDeclarations,
  generateReactPackage,
  generateSvelteComponent,
  generateSvelteDeclarations,
  generateSveltePackage,
  parseCustomElementsManifest,
  scaffoldReactIntegration,
  scaffoldSvelteIntegration,
  writeFrameworkAdapterPackage,
} from './frameworks'
export type {
  CemDeclaration,
  CemDeclarationKind,
  CemEvent,
  CemMember,
  CemMemberKind,
  CemModule,
  CemModuleKind,
  CemSlot,
  CemType,
  CustomElementsManifest,
  FrameworkAdapterOptions,
  FrameworkOnboardingOptions,
  FrameworkOnboardingResult,
  GeneratedAdapterPackage,
  UiAdapterFramework,
  UiComponentDescriptor,
  UiComponentEvent,
  UiComponentProp,
  WrittenAdapterReport,
} from './frameworks'
