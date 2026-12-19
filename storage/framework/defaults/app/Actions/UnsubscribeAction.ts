import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { unsubscribe, unsubscribeAll } from '@stacksjs/newsletter'
import { EmailList, Subscriber } from '@stacksjs/orm'
import { subscriptionPage as unsubscribePage } from './subscription-page'

const HTML_HEADERS = { 'Content-Type': 'text/html; charset=utf-8' }

export default new Action({
  name: 'UnsubscribeAction',
  description: 'Handle email unsubscription via token (subscriber UUID or per-list pivot UUID)',
  method: 'GET',

  async handle(request: RequestInstance) {
    const token = String(request.get('token') ?? '').trim()

    if (!token) {
      return new Response(unsubscribePage('Missing token', 'The unsubscribe link is invalid.', false), {
        status: 400,
        headers: HTML_HEADERS,
      })
    }

    // Two flavors of token can land here:
    //   1. EmailListSubscriber.uuid → per-list (newsletter) unsubscribe.
    //      We only flip this one row; other lists + transactional mail
    //      keep flowing.
    //   2. Subscriber.uuid → legacy global unsubscribe (drops every list).
    //
    // We try the per-list pivot first because it's the safer scope —
    // if a recipient kept an old link around, we'd rather honor it as
    // a single-list unsubscribe than nuke their entire subscription.
    // UUIDs are universally unique so the lookups never collide.
    try {
      const result = await unsubscribe(token)
      if (result.ok && result.listId) {
        const list = await EmailList.find(result.listId)
        const listName = list?.name ?? 'this list'

        if (result.alreadyUnsubscribed) {
          return new Response(unsubscribePage('Already unsubscribed', `${result.email ?? 'Your address'} has already been unsubscribed from ${listName}.`, true), {
            status: 200,
            headers: HTML_HEADERS,
          })
        }

        return new Response(unsubscribePage('Unsubscribed', `${result.email ?? 'Your address'} has been successfully unsubscribed from ${listName}. You will no longer receive emails from this list.`, true), {
          status: 200,
          headers: HTML_HEADERS,
        })
      }

      const subscriber = await Subscriber.where('uuid', token).first()

      if (!subscriber) {
        return new Response(unsubscribePage('Invalid link', 'This unsubscribe link is invalid or has already been used.', false), {
          status: 404,
          headers: HTML_HEADERS,
        })
      }

      // Retry the whole opt-out even if a previous attempt only changed
      // the subscriber row. The newsletter service preserves suppressions.
      const changed = await unsubscribeAll(subscriber.email)
      if (!changed && subscriber.status === 'unsubscribed') {
        return new Response(unsubscribePage('Already unsubscribed', `${subscriber.email} has already been unsubscribed.`, true), {
          status: 200,
          headers: HTML_HEADERS,
        })
      }

      if (subscriber.status === 'pending' || subscriber.status === 'subscribed')
        await subscriber.update({ unsubscribed_at: new Date().toISOString() })

      return new Response(unsubscribePage('Unsubscribed', `${subscriber.email} has been successfully unsubscribed. You will no longer receive emails from us.`, true), {
        status: 200,
        headers: HTML_HEADERS,
      })
    }
    catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      console.error('Unsubscribe error:', message)
      return new Response(unsubscribePage('Error', 'Something went wrong. Please try again later.', false), {
        status: 500,
        headers: HTML_HEADERS,
      })
    }
  },
})
