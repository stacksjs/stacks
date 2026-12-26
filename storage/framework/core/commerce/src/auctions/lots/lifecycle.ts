import type { AuctionItemRow, AuctionRow, AuctionSettlement, BidRow, ItemOutcome, PledgeRow } from '../types'
import { db, lockRow, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { effectiveCloseAt } from '../engine/anti-snipe'
import { determineWinner, settle } from '../engine/winners'
import { broadcastItemClosed } from '../realtime'
import { currencyFor } from '../rules'
import { fetchAuction, fetchItems } from './fetch'

function isoOf(value: Date): string {
  return value.toISOString().slice(0, 19).replace('T', ' ')
}

/**
 * Open an auction for bidding.
 *
 * Lots go open with it. A lot held back deliberately (a live-auction headline
 * item that is only listed for display) keeps whatever status it already has if
 * it is not `draft`.
 */
export async function openAuction(auctionId: number, now: Date = new Date()): Promise<AuctionRow | null> {
  await db
    .updateTable('auctions')
    .set({ status: 'open', opens_at: isoOf(now) })
    .where('id', '=', auctionId)
    .execute()

  await db
    .updateTable('auction_items')
    .set({ status: 'open' })
    .where('auction_id', '=', auctionId)
    .where('status', '=', 'closed')
    .execute()

  return fetchAuction(auctionId)
}

/**
 * Close one lot and decide it.
 *
 * Returns the outcome, or null when the lot was already resolved - which makes
 * the function safe to call from a per-minute job that may overlap with an
 * organizer clicking "close now" on the same lot.
 *
 * `onlyIfDue` leaves the lot open when its time is not up after all: a bid that
 * landed since `item` was read may have extended it.
 */
export async function closeItem(item: AuctionItemRow, now: Date = new Date(), options: { onlyIfDue?: boolean } = {}): Promise<ItemOutcome | null> {
  if (item.status === 'sold' || item.status === 'passed')
    return null

  const outcome = await db.transaction(async (trx: any): Promise<ItemOutcome | null> => {
    // Lock the lot row and read fresh lot + bids INSIDE the same transaction
    // so a concurrent late bid cannot race closeItem() and get marked 'lost'.
    await lockRow(trx, 'auction_items', { id: item.id })
    const liveItem = (await trx
      .selectFrom('auction_items')
      .selectAll()
      .where('id', '=', item.id)
      .executeTakeFirst()) as AuctionItemRow | undefined

    if (!liveItem || liveItem.status === 'sold' || liveItem.status === 'passed')
      return null

    if (options.onlyIfDue) {
      const auction = (await trx
        .selectFrom('auctions')
        .selectAll()
        .where('id', '=', liveItem.auction_id)
        .executeTakeFirst()) as AuctionRow | undefined
      if (!auction || liveItem.status !== 'open' || effectiveCloseAt(liveItem, auction.closes_at) > now)
        return null
    }

    const bids = (await trx
      .selectFrom('bids')
      .selectAll()
      .where('auction_item_id', '=', item.id)
      .execute()) as unknown as BidRow[] | undefined

    const decided = determineWinner(liveItem, bids ?? [])

    await trx
      .updateTable('auction_items')
      .set({ status: decided.status, closes_at: isoOf(now) })
      .where('id', '=', item.id)
      .execute()

    if (decided.winningBidId) {
      await trx
        .updateTable('bids')
        .set({ status: 'won' })
        .where('id', '=', decided.winningBidId)
        .execute()
    }

    // Everything still live on this lot (excluding the winning bid) lost.
    let loseQuery = trx
      .updateTable('bids')
      .set({ status: 'lost' })
      .where('auction_item_id', '=', item.id)
      .where('status', 'in', ['leading', 'outbid'])
    if (decided.winningBidId)
      loseQuery = loseQuery.where('id', '!=', decided.winningBidId)
    await loseQuery.execute()

    return decided
  }, sqliteWriteOptions())

  if (!outcome)
    return null

  await broadcastItemClosed(item.auction_id, item.id, {
    status: outcome.status,
    amount: outcome.amount,
    winnerName: outcome.winnerName,
  }).catch(() => undefined)

  return outcome
}

/**
 * Close every lot whose time is up, honouring anti-snipe extensions.
 *
 * This is what the per-minute job calls. It reads each lot's own close time
 * (which a late bid may have pushed out seconds ago) rather than the auction's,
 * so an extension always wins over the schedule.
 */
export async function closeDueItems(auctionId: number, now: Date = new Date()): Promise<ItemOutcome[]> {
  const auction = await fetchAuction(auctionId)
  if (!auction)
    return []

  const items = await fetchItems(auctionId)
  const outcomes: ItemOutcome[] = []

  for (const item of items) {
    if (item.status !== 'open')
      continue

    if (effectiveCloseAt(item, auction.closes_at) > now)
      continue

    const outcome = await closeItem(item, now, { onlyIfDue: true })
    if (outcome)
      outcomes.push(outcome)
  }

  return outcomes
}

/**
 * Close the auction itself: resolve every remaining lot, then mark it closed.
 */
export async function closeAuction(auctionId: number, now: Date = new Date()): Promise<ItemOutcome[]> {
  const items = await fetchItems(auctionId)
  const outcomes: ItemOutcome[] = []

  for (const item of items) {
    const outcome = await closeItem(item, now)
    if (outcome)
      outcomes.push(outcome)
  }

  await db
    .updateTable('auctions')
    .set({ status: 'closed', closes_at: isoOf(now) })
    .where('id', '=', auctionId)
    .execute()

  return outcomes
}

/**
 * The settlement sheet: what every lot did, what the night raised, and how it
 * measured against the goal and against fair market value.
 *
 * Read-only by default. Pass `{ markSettled: true }` once the school has
 * actually invoiced, which is a decision a person makes, not a job.
 */
export async function settleAuction(auctionId: number, opts: { markSettled?: boolean, now?: Date } = {}): Promise<AuctionSettlement | null> {
  const auction = await fetchAuction(auctionId)
  if (!auction)
    return null

  const items = await fetchItems(auctionId)

  const bids = (await db
    .selectFrom('bids')
    .selectAll()
    .where('auction_id', '=', auctionId)
    .execute()) as unknown as BidRow[] | undefined

  const pledges = (await db
    .selectFrom('pledges')
    .selectAll()
    .where('auction_id', '=', auctionId)
    .execute()) as unknown as PledgeRow[] | undefined

  const bidsByItem = new Map<number, BidRow[]>()
  for (const bid of bids ?? []) {
    const list = bidsByItem.get(bid.auction_item_id) ?? []
    list.push(bid)
    bidsByItem.set(bid.auction_item_id, list)
  }

  // A lot that already closed keeps the outcome it closed with; an open lot is
  // reported on its bids as they stand, so the sheet is meaningful mid-auction
  // as well as after it.
  const outcomes = items.map((item) => {
    const outcome = determineWinner(item, bidsByItem.get(item.id) ?? [])
    return item.status === 'passed' ? { ...outcome, status: 'passed' as const } : outcome
  })

  if (opts.markSettled) {
    await db
      .updateTable('auctions')
      .set({ status: 'settled' })
      .where('id', '=', auctionId)
      .execute()
  }

  return settle(items, outcomes, pledges ?? [], {
    auctionId,
    currency: currencyFor(auction),
    goalAmount: auction.goal_amount ?? null,
  })
}

/**
 * Lots that close within `withinMinutes`, for the "closing soon" notice and for
 * the organizer's watchlist of items still short of their fair market value.
 */
export async function closingSoon(auctionId: number, withinMinutes: number, now: Date = new Date()): Promise<AuctionItemRow[]> {
  const auction = await fetchAuction(auctionId)
  if (!auction)
    return []

  const cutoff = new Date(now.getTime() + withinMinutes * 60_000)

  return (await fetchItems(auctionId)).filter((item) => {
    if (item.status !== 'open')
      return false
    const closes = effectiveCloseAt(item, auction.closes_at)
    return closes > now && closes <= cutoff
  })
}
