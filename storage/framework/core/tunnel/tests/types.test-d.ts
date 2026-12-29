import type {
  DeployTunnelServerConfig,
  DestroyTunnelServerConfig,
  TunnelConnectInfo,
  TunnelDeployResult,
  TunnelOptions,
  TunnelReconnectInfo,
  TunnelRequestInfo,
  TunnelResponseInfo,
  TunnelTarget,
} from '../src/index'
import { deployTunnelServer, destroyTunnelServer } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const _targetPort: TunnelTarget = 3000
const _opts: TunnelOptions = {
  port: 3000,
  onConnect: (info: TunnelConnectInfo) => void info.url,
  onRequest: (req: TunnelRequestInfo) => void req.method,
  onResponse: (res: TunnelResponseInfo) => void res.status,
  onReconnecting: (info: TunnelReconnectInfo) => void info.attempt,
}
const _deployCfg: DeployTunnelServerConfig = { domain: 'tunnels.example.com', enableSsl: true }
const _destroyCfg: DestroyTunnelServerConfig = { domain: 'tunnels.example.com' }

const _deploy = () => deployTunnelServer(_deployCfg)
const _destroy = () => destroyTunnelServer(_destroyCfg)
void [_targetPort, _opts, _deploy, _destroy]

type _Checks = [
  Expect<Equal<Awaited<ReturnType<typeof _deploy>>, TunnelDeployResult>>,
  Expect<Equal<Awaited<ReturnType<typeof _destroy>>, void>>,
]

export type { _Checks }
