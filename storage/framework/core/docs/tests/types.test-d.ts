import type {
  AllDeviceViewportsOptions,
  ScreenshotBackend,
  ScreenshotColorScheme,
  ScreenshotDeviceKind,
} from '../src/screenshots'
import type {
  StoryDriverOpenOptions,
  StoryFilmChapter,
  StoryFilmResult,
  StoryPlatform,
  StoryStatus,
} from '../src/stories'
import type {
  GenerateStyleGuideOptions,
  RunStyleGuideOptions,
  StyleGuideAppearance,
  StyleGuideProp,
  StyleGuideResult,
  StyleGuideSource,
} from '../src/style-guide'
import { captureMaskCss } from '../src/capture-masks'
import { allDeviceViewports } from '../src/screenshots'
import { assembleStoryFilm } from '../src/stories'
import { runStyleGuide } from '../src/style-guide'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const _maskCss = captureMaskCss(['[data-secret]', '.token'] as const)
type _MaskReturn = Expect<Equal<typeof _maskCss, string>>

const _vpOpts: AllDeviceViewportsOptions = { includeDark: true, includeLaptop: false }
const _viewports = allDeviceViewports(_vpOpts)
const _backend: ScreenshotBackend = 'webkit'
const _device: ScreenshotDeviceKind = 'desktop'
const _scheme: ScreenshotColorScheme = 'dark'

const _status: StoryStatus = 'passed'
const _platform: StoryPlatform = 'browser'
const _openOpts: StoryDriverOpenOptions = { videoPath: '/tmp/v.mp4', fps: 12, signal: new AbortController().signal }
const _chapter: StoryFilmChapter = { title: 'Intro', start: 0, end: 1000 }
const _film = () => assembleStoryFilm(['manifest.json'] as const, 'out.mp4')
type _FilmReturn = Expect<Equal<Awaited<ReturnType<typeof _film>>, StoryFilmResult>>

const _requiredGuide = () => runStyleGuide({ check: true })
const _optionalGuide = () => runStyleGuide({ optional: true })
const _dynamicGuide = (opts: RunStyleGuideOptions) => runStyleGuide(opts)

type _RequiredGuideReturn = Expect<Equal<Awaited<ReturnType<typeof _requiredGuide>>, StyleGuideResult>>
type _OptionalGuideReturn = Expect<Equal<Awaited<ReturnType<typeof _optionalGuide>>, StyleGuideResult | undefined>>
type _DynamicGuideReturn = Expect<Equal<Awaited<ReturnType<typeof _dynamicGuide>>, StyleGuideResult | undefined>>

const _source: StyleGuideSource = { id: 'ui', directory: 'resources/components' }
const _appearance: StyleGuideAppearance = { name: 'Dark', background: '#111', foreground: '#eee' }
const _prop: StyleGuideProp = { name: 'label', type: 'string', description: 'Button label' }
const _genOpts: GenerateStyleGuideOptions = { check: false }

export function checkDocsRejections(): void {
  // @ts-expect-error invalid StoryStatus literal
  const _badStatus: StoryStatus = 'skipped'
  // @ts-expect-error invalid StoryPlatform literal
  const _badPlatform: StoryPlatform = 'windows'
  // @ts-expect-error invalid ScreenshotBackend literal
  const _badBackend: ScreenshotBackend = 'firefox'
  // @ts-expect-error invalid ScreenshotColorScheme literal
  const _badScheme: ScreenshotColorScheme = 'auto'
  void [_badStatus, _badPlatform, _badBackend, _badScheme]
}

void [_viewports, _backend, _device, _scheme, _status, _platform, _openOpts, _chapter, _source, _appearance, _prop, _genOpts]

type _Checks = [
  _MaskReturn,
  _FilmReturn,
  _RequiredGuideReturn,
  _OptionalGuideReturn,
  _DynamicGuideReturn,
]

export type { _Checks }
