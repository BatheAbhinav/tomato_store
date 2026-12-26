import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Tx } from '../platform/db.js';
import { offers, orders, riders, type OfferRow, type OrderRow } from '../platform/schema.js';

/**
 * Row-level steps shared by dispatch, accept, expiry, cancel and delivery.
 *
 * Lock order is always order, then rider, with one of each per transaction. That makes deadlock
 * impossible, and it means whoever holds the order lock decides that order's fate alone.
 */
export async function lockOrder(tx: Tx, orderId: string): Promise<OrderRow | undefined> {
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
    return order;
}

/** Takes one capacity slot, or returns false when the rider is full. */
export async function reserveRiderSlot(tx: Tx, riderId: string): Promise<boolean> {
    const rows = await tx
        .update(riders)
        .set({ activeLoad: sql`${riders.activeLoad} + 1` })
        .where(and(eq(riders.id, riderId), sql`${riders.activeLoad} < ${riders.capacity}`))
        .returning({ id: riders.id });
    return rows.length === 1;
}

export async function releaseRiderSlot(tx: Tx, riderId: string) {
    await tx
        .update(riders)
        .set({ activeLoad: sql`${riders.activeLoad} - 1` })
        .where(eq(riders.id, riderId));
}

/** Ends the order's pending or accepted offer, if any, and frees the rider's slot. Needs the order lock. */
export async function releaseLiveOffer(
    tx: Tx,
    orderId: string,
    to: 'EXPIRED' | 'REVOKED',
): Promise<OfferRow | undefined> {
    const [offer] = await tx
        .update(offers)
        .set({ status: to, resolvedAt: sql`clock_timestamp()` })
        .where(and(eq(offers.orderId, orderId), inArray(offers.status, ['PENDING', 'ACCEPTED'])))
        .returning();
    if (offer) await releaseRiderSlot(tx, offer.riderId);
    return offer;
}
