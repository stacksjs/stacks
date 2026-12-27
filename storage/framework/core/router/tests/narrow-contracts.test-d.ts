import type {
  ControllerMethodName,
  OhDearHealthRouteOptions,
  RouterAction,
  StacksRequest,
  TusCompletedUpload,
  TusRouteOptions,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// Inline RouterAction handlers receive StacksRequest automatically (no explicit `: Request` or `: any`)
const inlineAction: RouterAction = {
  authorize(req) {
    type _Req = Expect<Equal<typeof req, StacksRequest>>
    const _ok: _Req = true
    void _ok
    return true
  },
  handle(req) {
    type _Req = Expect<Equal<typeof req, StacksRequest>>
    const _ok: _Req = true
    void _ok
    return { url: req.url }
  },
  validationResponse(errors, req) {
    type _Req = Expect<Equal<typeof req, StacksRequest>>
    const _ok: _Req = true
    void _ok
    return Response.json({ errors, url: req.url }, { status: 422 })
  },
}
void inlineAction

// ControllerMethodName infers both instance and static methods cleanly without any
class UserController {
  static boot(): void {}
  index(): string { return 'ok' }
  show(_id: string): number { return 1 }
  readonly label = 'users'
}

type _Methods = Expect<Equal<ControllerMethodName<typeof UserController>, 'boot' | 'index' | 'show'>>

// TusRouteOptions and OhDearHealthRouteOptions avoid any
const tusOpts: TusRouteOptions = {
  storageKey(upload) {
    type _Upload = Expect<Equal<typeof upload, TusCompletedUpload>>
    const _ok: _Upload = true
    void _ok
    return upload.id
  },
  onUploadComplete(upload, ctx) {
    type _Upload = Expect<Equal<typeof upload, TusCompletedUpload>>
    type _Req = Expect<Equal<typeof ctx.request, StacksRequest>>
    const _ok: [_Upload, _Req] = [true, true]
    void _ok
  },
}
void tusOpts

const healthOpts: OhDearHealthRouteOptions = {
  registry: { run: async () => ({ ok: true }) },
}
void healthOpts

type _All = [_Methods]
export type { _All }
