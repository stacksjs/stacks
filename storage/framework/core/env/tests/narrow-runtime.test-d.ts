import type { AppEnvironment, CIProviderName, EnvEnumKey } from '../src'
import { appEnv, envEnum, provider, requireEnv } from '../src'

const currentEnv: AppEnvironment = appEnv()
const ci: CIProviderName = provider
const enumKey: EnvEnumKey = 'STORAGE_DRIVER'
const drivers: readonly ['local', 'public', 's3', 'gcs', 'sftp', 'azure'] = envEnum.STORAGE_DRIVER

const required = requireEnv(['APP_KEY', 'APP_NAME', 'CUSTOM_SECRET'])
const appKey: string = required.APP_KEY
const appName: string = required.APP_NAME
const customSecret: string = required.CUSTOM_SECRET

const dynamicKeys: string[] = ['APP_KEY']
const dynamicEnv = requireEnv(dynamicKeys)
const maybeKey: string | undefined = dynamicEnv.APP_KEY

void [currentEnv, ci, enumKey, drivers, appKey, appName, customSecret, maybeKey]

export function narrowRejections(): void {
  // @ts-expect-error provider is narrowed to known CIProviderName union
  const badProvider: 'not-a-ci' = provider
  // @ts-expect-error required APP_KEY is non-undefined string
  const cannotBeUndefined: undefined = required.APP_KEY
  void [badProvider, cannotBeUndefined]
}
