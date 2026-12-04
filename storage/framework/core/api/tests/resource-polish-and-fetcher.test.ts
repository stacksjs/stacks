import { afterEach, describe, expect, it } from 'bun:test'
import { Http, StrayRequestException } from '../../http/src'
import { fetcher } from '../src/fetcher'
import type { ResourceResponseContext } from '../src/resource'
import { JsonResource, ResourceCollection } from '../src/resource'

afterEach(() => {
  Http.restore()
})

describe('API Resource polish', () => {
  interface Member {
    id: number
    name: string
    nickname?: string | null
    pivot?: { role: string, table?: string, joined_at?: string }
    orders_sum_total?: number
    reviews_avg_rating?: number
  }

  class MemberResource extends JsonResource<Member> {
    toArray() {
      return {
        id: this.resource.id,
        name: this.resource.name,
        nickname: this.whenHas('nickname'),
        nicknameUpper: this.whenHas('nickname', (v: string | null) => v ? v.toUpperCase() : 'NONE'),
        role: this.whenPivotLoaded('team_user', (pivot: { role: string }) => pivot.role),
        fallbackRole: this.whenPivotLoaded('other_table', () => 'nope', 'guest'),
        totalSpent: this.whenAggregated('orders_sum_total'),
        avgRating: this.whenAggregated('reviews_avg_rating', (v: number) => Number(v.toFixed(1))),
        missingAgg: this.whenAggregated('posts_max_views', undefined, 0),
      }
    }

    override withResponse(request: Record<string, unknown> | undefined, response: ResourceResponseContext): void {
      response.header('X-Resource', 'MemberResource')
      if (request?.created)
        response.status(201)
    }
  }

  it('supports whenHas, whenPivotLoaded, and whenAggregated', () => {
    const minimal = new MemberResource({ id: 1, name: 'Ada' }).resolve()
    expect(minimal).toEqual({
      id: 1,
      name: 'Ada',
      fallbackRole: 'guest',
      missingAgg: 0,
    })
    expect('nickname' in minimal).toBe(false)
    expect('role' in minimal).toBe(false)
    expect('totalSpent' in minimal).toBe(false)

    const loaded = new MemberResource({
      id: 2,
      name: 'Grace',
      nickname: 'hopper',
      pivot: { role: 'maintainer', table: 'team_user' },
      orders_sum_total: 450,
      reviews_avg_rating: 4.86,
    }).resolve()

    expect(loaded).toEqual({
      id: 2,
      name: 'Grace',
      nickname: 'hopper',
      nicknameUpper: 'HOPPER',
      role: 'maintainer',
      fallbackRole: 'guest',
      totalSpent: 450,
      avgRating: 4.9,
      missingAgg: 0,
    })

    // Wrong pivot table does not match
    const wrongPivot = new MemberResource({
      id: 3,
      name: 'Linus',
      pivot: { role: 'owner', table: 'org_user' },
    }).resolve()
    expect('role' in wrongPivot).toBe(false)

    // Null attribute value still satisfies whenHas
    const nullNickname = new MemberResource({
      id: 4,
      name: 'Alan',
      nickname: null,
    }).resolve()
    expect(nullNickname.nickname).toBeNull()
    expect(nullNickname.nicknameUpper).toBe('NONE')
  })

  it('supports preserveKeys on ResourceCollection', () => {
    const keyedInput = {
      admin: { id: 1, name: 'Ada' },
      editor: { id: 2, name: 'Grace' },
    }

    // Default preserveKeys = false flattens to array
    const flat = MemberResource.collection(keyedInput)
    expect(flat.preserveKeys).toBe(false)
    expect(Array.isArray(flat.toResponse().data)).toBe(true)
    expect(flat.toResponse().data).toHaveLength(2)

    // preserveKeys = true keeps keys
    class KeyedMemberCollection extends ResourceCollection<Member, MemberResource> {
      override preserveKeys = true

      override withResponse(_req: Record<string, unknown> | undefined, response: ResourceResponseContext): void {
        response.header('X-Collection', 'Keyed').status(206)
      }
    }

    const preserved = new KeyedMemberCollection(keyedInput, MemberResource)
    expect(preserved.count()).toBe(2)
    expect(preserved.isNotEmpty()).toBe(true)
    const body = preserved.toResponse()
    expect(body.data.admin.name).toBe('Ada')
    expect(body.data.editor.name).toBe('Grace')

    // withResponse hook on collection
    const httpRes = preserved.toHttpResponse()
    expect(httpRes.status).toBe(206)
    expect(httpRes.headers.get('x-collection')).toBe('Keyed')
  })

  it('invokes withResponse() hook on JsonResource via toHttpResponse() / response()', async () => {
    const res = new MemberResource({ id: 1, name: 'Ada' })
    const httpRes = res.response({ created: true })
    expect(httpRes.status).toBe(201)
    expect(httpRes.headers.get('x-resource')).toBe('MemberResource')
    expect(httpRes.headers.get('content-type')).toBe('application/json')
    const json = await httpRes.json() as { data: { id: number, name: string } }
    expect(json.data.name).toBe('Ada')
  })
})

describe('fetcher integration with Http facade', () => {
  it('honors Http.fake(), Http.preventStrayRequests(), and supports baseUrl, retry, and middleware', async () => {
    Http.fakeSequence('https://api.example.test/v1/items*')
      .push({ error: 'temporary' }, 503)
      .push({ items: ['a', 'b'] }, 200)
    Http.preventStrayRequests()

    const hooks: string[] = []
    const res = await fetcher
      .baseUrl('https://api.example.test/v1')
      .retry(2, 5)
      .withRequestMiddleware((ctx) => {
        ctx.headers.set('X-Client', 'stacks-fetcher')
        hooks.push('req')
      })
      .beforeSending(() => {
        hooks.push('before')
      })
      .withResponseMiddleware((response) => {
        hooks.push(`res:${response.status}`)
      })
      .get<{ items: string[] }>('/items')

    expect(res.ok()).toBe(true)
    expect(res.data).toEqual({ items: ['a', 'b'] })
    expect(hooks).toEqual(['req', 'before', 'before', 'res:200'])

    Http.assertSentCount(2)
    Http.assertSent(req => req.header('x-client') === 'stacks-fetcher')

    await expect(fetcher.get('https://stray.example.test/nope')).rejects.toBeInstanceOf(StrayRequestException)
  })
})
