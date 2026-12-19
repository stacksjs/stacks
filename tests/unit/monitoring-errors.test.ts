import type { RequestInstance } from '@stacksjs/types'
import { errors } from '@stacksjs/commerce'
import { expect, spyOn, test } from 'bun:test'
import { resetDashboardProviders, resolveDashboardDriver } from '../../storage/framework/defaults/app/Actions/Dashboard/dashboard-provider'
import * as errorProvider from '../../storage/framework/defaults/app/Actions/Monitoring/error-provider'
import destroy from '../../storage/framework/defaults/app/Actions/Monitoring/ErrorDestroyAction'
import ignore from '../../storage/framework/defaults/app/Actions/Monitoring/ErrorIgnoreAction'
import resolve from '../../storage/framework/defaults/app/Actions/Monitoring/ErrorResolveAction'
import show from '../../storage/framework/defaults/app/Actions/Monitoring/ErrorShowAction'
import reopen from '../../storage/framework/defaults/app/Actions/Monitoring/ErrorUnresolveAction'

const mutations = [
  [destroy, 'destroyGroup'],
  [ignore, 'ignoreGroup'],
  [resolve, 'resolveGroup'],
  [reopen, 'unresolveGroup'],
] as const

function request(input: Record<string, unknown>): RequestInstance {
  return {
    get: (key: string) => input[key],
    string: (key: string) => String(input[key] ?? ''),
  } as RequestInstance
}

test('BugHQ triage cannot change or delete a matching local error group', async () => {
  const driver = await resolveDashboardDriver('errors')
  driver.name = 'hq'
  try {
    for (const [action, method] of mutations) {
      const write = spyOn(errors, method).mockResolvedValue(true)
      try {
        const result = await action.handle(request({ type: 'Error', message: 'same title' }))
        expect(result.status).toBe(409)
        expect(write).not.toHaveBeenCalled()
      }
      finally {
        write.mockRestore()
      }
    }
  }
  finally {
    resetDashboardProviders()
  }
})

test('a list of messages cannot be coerced to the name of a local group', async () => {
  const write = spyOn(errors, 'destroyGroup').mockResolvedValue(true)
  try {
    const result = await destroy.handle(request({ type: 'Error', message: ['one', 'two'] }))
    expect(result.status).toBe(400)
    expect(write).not.toHaveBeenCalled()
    expect((await destroy.handle(request({ type: 'Error', message: ' one,two ' }))).status).toBe(200)
    expect(write).toHaveBeenCalledWith('Error', ' one,two ')
  }
  finally {
    write.mockRestore()
  }
})

test('opaque digit-only issue ids retain leading zeros and full precision', async () => {
  const read = spyOn(errorProvider, 'readErrorById').mockResolvedValue({ data: undefined })
  try {
    for (const id of ['0007', '9007199254740993']) {
      await show.handle({ getParam: () => id } as unknown as RequestInstance)
      expect(read).toHaveBeenLastCalledWith(id)
    }
  }
  finally {
    read.mockRestore()
  }
})
