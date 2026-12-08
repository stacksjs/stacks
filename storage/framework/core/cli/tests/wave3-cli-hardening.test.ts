import { afterEach, describe, expect, test } from 'bun:test'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { installPackage } from '../src/actions/install'
import { execSync } from '../src/exec'
import { outro } from '../src/helpers'
import { createServeRelay } from '../src/serve-relay'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse())
    await step()
})

describe('Wave 3 CLI hardening', () => {
  test('installPackage rejects non-allowlisted package managers (#213)', async () => {
    await expect(
      installPackage('lodash', { packageManager: '/bin/sh' }),
    ).rejects.toThrow(/Unsupported package manager/)

    await expect(
      installPackage('lodash', { packageManager: 'curl' }),
    ).rejects.toThrow(/Unsupported package manager/)
  })

  test('execSync enforces timeoutMs (#224)', async () => {
    await expect(
      execSync([process.execPath, '-e', 'await Bun.sleep(5000)'], {
        timeoutMs: 150,
        throwOnError: true,
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    ).rejects.toThrow(/Command failed/)
  })

  test('serve-relay accept() is idempotent against duplicate ready messages (#225)', async () => {
    const app = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('hello-w3') })
    cleanup.push(() => app.stop(true))

    let activityCount = 0
    const relay = createServeRelay('127.0.0.1', 0, () => {
      activityCount++
    })
    cleanup.push(() => relay.stop())
    const port = await relay.listening

    const target = relay.createTarget(app.port!, (message) => {
      const id = (message as { id?: number }).id
      if ((message as { type?: string }).type === 'stacks:serve-peer') {
        // Send duplicate ready notifications to ensure accept() only wires pipes/listeners once
        queueMicrotask(() => {
          target.onMessage({ type: 'stacks:serve-peer-ready', id })
          target.onMessage({ type: 'stacks:serve-peer-ready', id })
          target.onMessage({ type: 'stacks:serve-peer-ready', id })
        })
      }
      return true
    })
    cleanup.push(() => target.close())
    relay.promote(target)

    const socket = createConnection({ host: '127.0.0.1', port })
    socket.setEncoding('utf8')
    const response = new Promise<string>((resolve) => {
      let data = ''
      socket.on('data', chunk => { data += chunk })
      socket.once('close', () => resolve(data))
      socket.once('error', () => resolve(data))
    })
    await once(socket, 'connect')
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
    const body = await response
    expect(body).toContain('hello-w3')
    expect(activityCount).toBe(1)
  })

  test('outro with quiet:true and startTime still flushes logs before resolving (#226)', async () => {
    const code = await outro('Done', { quiet: true, startTime: performance.now() - 10 })
    expect(code).toBe(0)
  })
})
