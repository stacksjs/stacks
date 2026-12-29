export * from './browser-bughq'
export * from './bughq'
export * from './context'
export * from './exceptions'
export * from './handler'
export * from './http'
export * from './model'
export * from './reporters'
export * from './solutions'
export * from './stack-trace'
export * from './utils'
export * from './unique-violation'

// Result type exports
export type {
  Err,
  Ok,
  Result,
  ResultAsync,
} from 'ts-error-handling'

export {
  err,
  fromPromise,
  ok,
} from 'ts-error-handling'

// The four illustrations the production error page draws from
export type { ErrorIllustration } from './error-illustrations'

export {
  ERROR_ILLUSTRATIONS,
  errorIllustration,
  illustrationForStatus,
} from './error-illustrations'

// Error page exports (Ignition-style) - local implementation
export type {
  CodeSnippet,
  EnvironmentContext,
  ErrorPageConfig,
  ErrorPageData,
  ErrorPageEditor,
  ErrorPageTheme,
  HttpError as HttpErrorInfo,
  HttpStatusCode,
  JobContext,
  QueryInfo,
  RequestContext,
  RoutingContext,
  StackFrame,
  UserContext,
} from './error-page'

export {
  buildEditorUrl,
  buildErrorMarkdown,
} from './error-page-template'
export type { EditorName } from './error-page-template'
export {
  buildErrorPageViewModel,
  readVisibleContext,
} from './error-page-view-model'
export type {
  ErrorPageViewModel,
  FrameViewModel,
  KeyValueRow,
  TraceGroupViewModel,
} from './error-page-view-model'

export {
  createErrorHandler,
  ERROR_PAGE_CSS,
  ErrorPageHandler,
  errorResponse,
  HTTP_ERRORS,
  renderError,
  renderErrorPage,
  renderHttpErrorHints,
  renderProductionErrorPage,
} from './error-page'

