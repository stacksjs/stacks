import type { Collector } from '../collectors'
import { resolveRequestUser } from '../user'

export const authCollector: Collector = {
  name: 'auth',
  label: 'Auth',
  async collect(collection) {
    const { user, via } = await resolveRequestUser(collection.request)
    return {
      authenticated: user !== null,
      // How the request identified itself, whether or not the token was good.
      guard: via === 'none' ? 'guest' : via === 'bearer' ? 'token' : 'cookie',
      user,
    }
  },
}
