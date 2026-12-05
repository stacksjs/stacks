import { afterEach, describe, expect, test } from 'bun:test'
import {
  clearTrackedQueries,
  configureN1Detection,
  getN1DetectionConfig,
  getQueryShapeCounts,
  NPlusOneQueryError,
  resetN1DetectionConfig,
  runWithQueryTracking,
  runWithRequest,
  trackQuery,
} from '../src/index'

afterEach(() => {
  resetN1DetectionConfig()
  clearTrackedQueries()
})

describe('Active N+1 Query Guard', () => {
  test('only tracks read queries (SELECT / WITH) and ignores INSERT / UPDATE / DELETE / EXPLAIN', () => {
    const violations: string[] = []
    configureN1Detection({
      threshold: 2,
      mode: 'warn',
      onViolation: v => violations.push(v.shape),
    })

    runWithQueryTracking(() => {
      for (let i = 1; i <= 10; i++) {
        trackQuery(`INSERT INTO audit_logs (user_id, action) VALUES (${i}, 'login')`)
        trackQuery(`UPDATE users SET last_seen = ${i} WHERE id = ${i}`)
        trackQuery(`DELETE FROM sessions WHERE id = ${i}`)
        trackQuery(`EXPLAIN SELECT * FROM users WHERE id = ${i}`)
      }
      expect(getQueryShapeCounts().size).toBe(0)
      expect(violations).toEqual([])

      // WITH CTE read queries ARE tracked
      for (let i = 1; i <= 3; i++) {
        trackQuery(`WITH recent AS (SELECT * FROM posts WHERE user_id = ${i}) SELECT * FROM recent`)
      }
      expect(violations).toHaveLength(1)
      expect(violations[0]).toStartWith('WITH RECENT AS')

      // Leading SQL comments before SELECT ARE tracked
      for (let i = 1; i <= 3; i++) {
        trackQuery(`/* req-123 */ -- lookup\nSELECT * FROM profiles WHERE user_id = ${i}`)
      }
      expect(violations).toHaveLength(2)
    })
  })

  test('throws NPlusOneQueryError in throw mode when threshold is exceeded', () => {
    configureN1Detection({ threshold: 3, mode: 'throw', includeStack: true })

    let caught: unknown
    runWithQueryTracking(() => {
      trackQuery('SELECT * FROM comments WHERE post_id = 1')
      trackQuery('SELECT * FROM comments WHERE post_id = 2')
      trackQuery('SELECT * FROM comments WHERE post_id = 3')
      try {
        trackQuery('SELECT * FROM comments WHERE post_id = 4', 1.2, 'sqlite')
      }
      catch (err) {
        caught = err
      }
    })

    expect(caught).toBeInstanceOf(NPlusOneQueryError)
    const err = caught as NPlusOneQueryError
    expect(err.name).toBe('NPlusOneQueryError')
    expect(err.count).toBe(4)
    expect(err.threshold).toBe(3)
    expect(err.connection).toBe('sqlite')
    expect(err.shape).toBe('SELECT * FROM COMMENTS WHERE POST_ID = ?')
    expect(err.callerFrame).toBeDefined()
    expect(err.callerFrame).not.toContain('query-tracking.ts')
    expect(err.message).toContain('N+1 query detected')
    expect(err.message).toContain(err.callerFrame!)
  })

  test('off mode disables N+1 detection and shape counting', () => {
    const violations: unknown[] = []
    configureN1Detection({ threshold: 1, mode: 'off', onViolation: v => violations.push(v) })
    expect(getN1DetectionConfig().mode).toBe('off')

    runWithQueryTracking(() => {
      for (let i = 0; i < 10; i++)
        trackQuery(`SELECT * FROM orders WHERE id = ${i}`)
      expect(getQueryShapeCounts().size).toBe(0)
      expect(violations).toEqual([])
    })
  })

  test('runWithQueryTracking isolates concurrent async jobs and supports per-scope option overrides', async () => {
    configureN1Detection({ threshold: 5, mode: 'warn' })

    const [jobACount, jobBError] = await Promise.all([
      runWithQueryTracking(async () => {
        trackQuery('SELECT * FROM items WHERE id = 1')
        await Bun.sleep(5)
        trackQuery('SELECT * FROM items WHERE id = 2')
        return getQueryShapeCounts().get('SELECT * FROM ITEMS WHERE ID = ?')
      }),
      runWithQueryTracking(async () => {
        trackQuery('SELECT * FROM items WHERE id = 1')
        await Bun.sleep(2)
        try {
          trackQuery('SELECT * FROM items WHERE id = 2')
          return null
        }
        catch (err) {
          return err
        }
      }, { threshold: 1, mode: 'throw' }),
    ])

    expect(jobACount).toBe(2)
    expect(jobBError).toBeInstanceOf(NPlusOneQueryError)
  })

  test('throw mode also enforces N+1 inside HTTP request context regardless of APP_ENV', () => {
    const prevEnv = process.env.APP_ENV
    process.env.APP_ENV = 'production'
    try {
      configureN1Detection({ threshold: 2, mode: 'throw' })
      const fakeReq = new Request('https://app.example.com/posts') as any
      expect(() => {
        runWithRequest(fakeReq, () => {
          trackQuery('SELECT * FROM authors WHERE id = 1')
          trackQuery('SELECT * FROM authors WHERE id = 2')
          trackQuery('SELECT * FROM authors WHERE id = 3')
        })
      }).toThrow(NPlusOneQueryError)
    }
    finally {
      if (prevEnv === undefined)
        delete process.env.APP_ENV
      else
        process.env.APP_ENV = prevEnv
    }
  })
})
