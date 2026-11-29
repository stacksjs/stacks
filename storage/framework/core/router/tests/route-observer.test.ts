import { describe, expect, it } from 'bun:test'
import type { RouteMatch } from '../src/route-observer'
import { describeRouteHandler, onRouteMatched, publishRouteMatch, routeMatchedChannel } from '../src/route-observer'

describe('route match observer', () => {
  it('has no subscribers until one is attached', () => {
    expect(routeMatchedChannel.hasSubscribers).toBe(false)
  })

  it('names string, function and action handlers', () => {
    expect(describeRouteHandler('Actions/CarIndexAction')).toBe('Actions/CarIndexAction')
    expect(describeRouteHandler(function listCars() {})).toBe('listCars()')
    expect(describeRouteHandler(() => {})).toBe('Closure')
    expect(describeRouteHandler({ name: 'CarShowAction', handle() {} })).toBe('CarShowAction')
    expect(describeRouteHandler({ handle() {} })).toBe('Action')
  })

  it('splits the route key into method and path pattern', () => {
    const seen: RouteMatch[] = []
    const stop = onRouteMatched(match => seen.push(match))
    const request = new Request('http://localhost/cars/7')
    try {
      publishRouteMatch(request, 'get:/cars/{id}', 'Actions/CarShowAction', ['auth', 'throttle:60,1'])
    }
    finally {
      stop()
    }
    expect(seen).toEqual([{ request, method: 'GET', path: '/cars/{id}', handler: 'Actions/CarShowAction', middleware: ['auth', 'throttle:60,1'] }])
    expect(routeMatchedChannel.hasSubscribers).toBe(false)
  })
})
