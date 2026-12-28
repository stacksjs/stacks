import type { StxOptions } from '@stacksjs/stx'

// Local mirror of the CSS engine's config shape so we don't bring
// @stacksjs/ts-css into @stacksjs/types as a hard dependency. Apps that
// import these types only need the structural surface
// (shortcuts/theme/variants); when full fidelity is needed, projects can
// import `CssConfig` from `@stacksjs/ts-css/engine` directly.
interface CssConfig {
  shortcuts?: unknown
  theme?: unknown
  variants?: unknown
  [key: string]: unknown
}

export type Font = 'inter' | 'mona' | 'hubot'
export type Icon = 'heroicons' | 'hugeicons'
export type WebFontsProviders = 'google' | 'bunny' | 'fontshare'
export type Shortcuts = CssConfig['shortcuts']

export interface FontInfo {
  title: string
  text: string
}

export interface WebFontMeta {
  name: string
  weights?: (string | number)[]
  italic?: boolean
  provider?: WebFontsProviders
}

export interface UiFontsConfig {
  email?: FontInfo
  desktop?: FontInfo
  mobile?: FontInfo
  web?: FontInfo
  [key: string]: FontInfo | WebFontMeta | string | string[] | undefined
}

/**
 * **UI Engine Options**
 *
 * This type defines all of your UI Engine options. Because Stacks is fully-typed, you may
 * hover any of the options below and the definitions will be provided. In case you
 * have any questions, feel free to reach out via Discord or GitHub Discussions.
 */
export interface UiOptions extends StxOptions {
  /**
   * Which of the framework's default views to serve, read by `dev:views` and
   * the production server.
   *
   * Unset serves each default page only while the route bundle it posts to is
   * mounted - `/login` with `auth`, `/cart` with `dashboard` - see
   * `resolveViewPatterns` in `@stacksjs/config`. `true` serves every default
   * view whatever is mounted, `false` none, and a list the named subtrees.
   *
   * Declared here because it is read here. `config/ui.ts` sets it and had to
   * widen the type inline - `satisfies UiOptions & { defaultViews?: … }` - to
   * be allowed to, while the reader reached for it through a cast.
   */
  defaultViews?: boolean | string[]

  /**
   * Startup image placeholders and responsive delivery catalog, following
   * stx's config contract. 'auto' runs the pass when templates consume it;
   * true forces it and false disables it. The server bounds its wait before
   * binding with imageWarmupBindBudgetMs, inherited from the same contract.
   */
  imageWarmup?: StxOptions['imageWarmup']

  /**
   * How long a request will wait on the image warmup pass before being served
   * without it. Meaningless unless the pass runs, so it pairs with
   * `imageWarmup` above.
   */
  imageWarmupGraceMs?: number

  /**
   * **Shortcuts**
   *
   * Shortcuts provide you with the ability to combine
   * utility names for reusability purposes.
   *
   * @example
   * ```
   * config: {
   *   shortcuts: {
   *     'btn': 'px-4 py-2 rounded text-white bg-blue-500',
   *     'btn-lg': 'btn px-6 py-3',
   *   }
   * }
   * ```
   */
  shortcuts: Shortcuts

  /**
   * **Safelist**
   *
   * Use the `safelist` option to ensure the generation of
   * those utility classes. This is useful when certain
   * class names don’t exist in your content files.
   *
   * @example
   * ```ts
   * safelist: [
   *   'btn',
   *   'btn-lg',
   *   'btn-blue',
   *   'btn-blue-500',
   * ]
   */
  safelist: string

  /**
   * **Trigger String**
   *
   * The "trigger string" defines the class name markup
   * you want to add into your components.
   *
   * @default ':stx:'
   *
   * @example
   * ```ts
   * trigger: ':stx:'
   * ```
   */
  trigger?: string

  /**
   * **Class Prefix**
   *
   * The prefix for the compiled class name. When transforming
   * all utility classes into a single class, this prefix
   * will be added to the generated CSS class name.
   *
   * @default 'stx-'
   *
   * @example
   * ```ts
   * prefix: 'stx-'
   * ```
   */
  classPrefix?: string

  /**
   * **Hash Function**
   *
   * The hash function used to generate the class name.
   *
   * @example
   * ```ts
   * hash: (str: string) => {
   *   return str
   *     .split('')
   *     .reduce((a, b) => {
   *       a = ((a << 5) - a) + b.charCodeAt(0)
   *       return a & a
   *     }, 0)
   *     .toString(36)
   * }
   */
  hashFn?: (str: string) => string

  /**
   * **CSS Resets—Preset**
   *
   * Define a standard of reset CSS stylesheets. By default, the Tailwind
   * reset styles are utilized. You may set this value to `null`
   * if you prefer not applying any default stylesheets.
   *
   * @url https://github.com/stacksjs/ts-css
   * @todo preset needs to be added via a Vite plugin on development & build
   * @example
   * ```ts
   * reset: 'tailwind'
   * ```
   */
  reset?: ResetPreset

  /**
   * **Fonts**
   *
   * Define the fonts you want to use. By default, Stacks provides support
   * for several local font providers. You may set this value to
   * `null` if you prefer not utilize any local fonts.
   *
   * @see https://stacksjs.com/docs/fonts
   * ```
   */
  fonts?: UiFontsConfig | null

  useWebFonts?: boolean | WebFontsProviders

  /**
   * **Icon Sets**
   *
   * This value defines the icon sets you want to use. When using icons, they
   * are displayed utilizing a technique called "icons in pure css."
   * Learn more here https://antfu.me/posts/icons-in-pure-css.
   *
   * @see https://stacksjs.com/config/icons — list of available icon sets
   * @todo implement this into Vite build flow
   * @example
   * ```ts
   * icons: ['heroicons']
   * ```
   * @example
   * ```html
   * <i class="h-8 w-8 text-gray-500 i-hugeicons-outline-book-open" aria-hidden="true" />
   * ```
   */
  icons: Icon | Icon[]
  // icons: Record<string, () => Promise<any>>

  theme: CssConfig['theme']
  // plugins: CssConfig['plugins']
  // corePlugins: CssConfig['corePlugins']
  variants: CssConfig['variants']
  // darkMode: UserConfig['darkMode']
  // extend: UserConfig['extend']
  // screens: UserConfig['screens']
  // spacing: UserConfig['spacing']
  // backgroundColor: UserConfig['backgroundColor']
  // backgroundImage: UserConfig['backgroundImage']
}

export type UiConfig = Partial<UiOptions>

/**
 * **Style Reset — Preset**
 *
 * This value sets the "reset preset." A preset defines certain
 * CSS defaults to be applied.
 *
 * @default "tailwind"
 */
export type ResetPreset = 'tailwind' | 'normalize' | 'sanitize' | 'eric-meyer' | 'antfu' | null
