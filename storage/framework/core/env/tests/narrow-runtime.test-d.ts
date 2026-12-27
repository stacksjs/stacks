import type { AppEnvironment, CIProviderName, EnvEnumKey } from '../src'
import { appEnv, env, envEnum, provider, requireEnv } from '../src'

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

const isTestEnv: boolean = env.APP_ENV === 'test' || env.APP_ENV === 'testing'
const malwareDriver: 'auto' | 'guardian' | 'clamd' | 'eicar' | 'none' | undefined = env.MALWARE_DRIVER
const sshHostKey: 'pin' | 'accept-new' | 'insecure' | undefined = env.TS_CLOUD_SSH_HOST_KEY
const sshProfile: 'raspberry-pi' | 'generic' | undefined = env.TS_CLOUD_SSH_PROFILE
const sshPublishDns: '0' | '1' | undefined = env.TS_CLOUD_SSH_PUBLISH_DNS

void [currentEnv, ci, enumKey, drivers, appKey, appName, customSecret, maybeKey, isTestEnv, malwareDriver, sshHostKey, sshProfile, sshPublishDns]

export function narrowRejections(): void {
  // @ts-expect-error provider is narrowed to known CIProviderName union
  const badProvider: 'not-a-ci' = provider
  // @ts-expect-error required APP_KEY is non-undefined string
  const cannotBeUndefined: undefined = required.APP_KEY
  // @ts-expect-error invalid malware driver rejected by FrameworkEnv
  const badMalware: 'invalid-av' = env.MALWARE_DRIVER
  // @ts-expect-error invalid ssh host key policy rejected by FrameworkEnv
  const badHostKey: 'trust-all' = env.TS_CLOUD_SSH_HOST_KEY
  void [badProvider, cannotBeUndefined, badMalware, badHostKey]
}
