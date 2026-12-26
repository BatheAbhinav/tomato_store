import { Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { AppConfig } from '../platform/config.js';
import { Database } from '../platform/db.js';
import { QueueService } from '../platform/queue.js';
import { offers, orderEvents, orders, riders } from '../platform/schema.js';
import { LocationsService } from '../riders/locations.service.js';
import { lockOrder, releaseLiveOffer, reserveRiderSlot } from './offer-ledger.js';

export type DispatchResult = 'offered' | 'no_rider' | 'not_needed';

/**
 * Finds a rider for a READY order. Safe to run any number of times and in parallel: every decision is
 * re-checked under the order lock, and the database constraints back it up.
 */
@Injectable()
export class DispatchService {
    private readonly logger = new Logger('Dispatch');

    constructor(
        private readonly database: Database,
        private readonly locations: LocationsService,
        private readonly queue: QueueService,
        private readonly config: AppConfig,
    ) {}

    async dispatch(orderId: string): Promise<DispatchResult> {
        const { db } = this.database;
        const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
        if (!order || order.status !== 'READY' || order.riderId) return 'not_needed';

        const past = await db.select().from(offers).where(eq(offers.orderId, orderId));
        if (past.some((o) => o.status === 'PENDING' || o.status === 'ACCEPTED'))
            return 'not_needed';
        const tried = new Set(
            past.filter((o) => o.round === order.dispatchRound).map((o) => o.riderId),
        );

        const nearby = await this.locations.nearby(
            { lat: order.pickupLat, lng: order.pickupLng },
            this.config.dispatchRadiusM,
        );
        // Debug only: the sweep retries a waiting order every couple of seconds.
        if (nearby.length === 0) {
            this.logger.debug(
                `No online rider within ${this.config.dispatchRadiusM} m of order ${orderId}`,
            );
            return 'no_rider';
        }
        const free = await db
            .select({ id: riders.id })
            .from(riders)
            .where(
                and(
                    inArray(
                        riders.id,
                        nearby.map((r) => r.riderId),
                    ),
                    sql`${riders.activeLoad} < ${riders.capacity}`,
                ),
            );
        const freeIds = new Set(free.map((r) => r.id));
        const available = nearby.filter((r) => freeIds.has(r.riderId));

        for (const { riderId, distanceM } of available) {
            if (tried.has(riderId)) continue;
            const result = await this.offer(orderId, order.dispatchRound, riderId, distanceM);
            if (result !== 'rider_full') return result;
            this.logger.debug(`Rider ${riderId} filled up before order ${orderId} reached them`);
        }

        // Everyone available has already let it lapse: start over, and the next sweep offers it again.
        if (available.some((r) => tried.has(r.riderId))) {
            const started = await db
                .update(orders)
                .set({ dispatchRound: order.dispatchRound + 1 })
                .where(and(eq(orders.id, orderId), eq(orders.dispatchRound, order.dispatchRound)))
                .returning({ id: orders.id });
            if (started.length)
                this.logger.log(
                    `Order ${orderId}: all ${available.length} available riders let it lapse; starting round ${order.dispatchRound + 1}`,
                );
        } else {
            this.logger.debug(
                `No free rider for order ${orderId}: ${nearby.length} online nearby, all full`,
            );
        }
        return 'no_rider';
    }

    private async offer(orderId: string, round: number, riderId: string, distanceM: number) {
        const result = await this.database.db.transaction(
            async (tx): Promise<{ offerId: string } | 'not_needed' | 'rider_full'> => {
                const order = await lockOrder(tx, orderId);
                if (
                    !order ||
                    order.status !== 'READY' ||
                    order.riderId ||
                    order.dispatchRound !== round
                )
                    return 'not_needed';
                const live = await tx
                    .select({ id: offers.id })
                    .from(offers)
                    .where(
                        and(
                            eq(offers.orderId, orderId),
                            inArray(offers.status, ['PENDING', 'ACCEPTED']),
                        ),
                    );
                if (live.length > 0) return 'not_needed';
                if (!(await reserveRiderSlot(tx, riderId))) return 'rider_full';

                // Database time, taken after any lock wait, so the rider always gets the full window.
                const [offer] = await tx
                    .insert(offers)
                    .values({
                        orderId,
                        riderId,
                        round,
                        distanceM,
                        createdAt: sql`clock_timestamp()`,
                        expiresAt: sql`clock_timestamp() + make_interval(secs => ${this.config.offerTtlSeconds})`,
                    })
                    .returning();
                await tx.insert(orderEvents).values({
                    orderId,
                    type: 'OFFERED',
                    data: { offer_id: offer!.id, rider_id: riderId, distance_m: distanceM },
                });
                await this.queue.enqueueOfferExpiry(tx, offer!.id, offer!.expiresAt);
                return { offerId: offer!.id };
            },
        );
        if (typeof result === 'string') return result;
        this.logger.log(
            `Order ${orderId} offered to rider ${riderId}: offer=${result.offerId} distance=${distanceM} m ` +
                `round=${round} expires_in=${this.config.offerTtlSeconds} s`,
        );
        return 'offered' as const;
    }

    /** Ends an overdue offer and queues the next attempt in the same transaction. */
    async expire(offerId: string): Promise<boolean> {
        const { db } = this.database;
        const [found] = await db
            .select({ orderId: offers.orderId })
            .from(offers)
            .where(eq(offers.id, offerId));
        if (!found) return false;
        const riderId = await db.transaction(async (tx) => {
            await lockOrder(tx, found.orderId);
            const [due] = await tx
                .select({ id: offers.id })
                .from(offers)
                .where(
                    and(
                        eq(offers.id, offerId),
                        eq(offers.status, 'PENDING'),
                        sql`${offers.expiresAt} <= clock_timestamp()`,
                    ),
                );
            if (!due) return null;
            const expired = await releaseLiveOffer(tx, found.orderId, 'EXPIRED');
            await tx.insert(orderEvents).values({
                orderId: found.orderId,
                type: 'OFFER_EXPIRED',
                data: { offer_id: offerId, rider_id: expired!.riderId },
            });
            await this.queue.enqueueDispatch(tx, found.orderId);
            return expired!.riderId;
        });
        if (!riderId) {
            this.logger.debug(`Offer ${offerId} was already settled; nothing to expire`);
            return false;
        }
        this.logger.log(
            `Offer ${offerId} expired unanswered: order=${found.orderId} rider=${riderId}; trying the next rider`,
        );
        return true;
    }

    /** Safety net and retry loop: overdue offers whose job was lost, and READY orders still without a rider. */
    async sweep() {
        const { db } = this.database;
        const offline = await this.locations.removeSilent();
        if (offline > 0) this.logger.log(`${offline} silent riders went offline`);

        // A two second grace leaves normal expiry to its own job.
        const overdue = await db
            .select({ id: offers.id })
            .from(offers)
            .where(
                and(
                    eq(offers.status, 'PENDING'),
                    sql`${offers.expiresAt} < now() - interval '2 seconds'`,
                ),
            );
        // Normal expiry has its own job, so these were lost or delayed.
        if (overdue.length)
            this.logger.warn(`Sweep expiring ${overdue.length} overdue offers whose job was late`);
        await this.each(
            overdue.map((o) => o.id),
            (id) => this.expire(id),
        );

        // No limit: a capped oldest-first list would let orders in an empty area starve everyone else.
        const waiting = await db
            .select({ id: orders.id })
            .from(orders)
            .where(
                and(
                    eq(orders.status, 'READY'),
                    isNull(orders.riderId),
                    sql`${orders.readyAt} < now() - interval '1 second'`,
                    sql`NOT EXISTS (SELECT 1 FROM ${offers} o WHERE o.order_id = ${orders.id} AND o.status IN ('PENDING', 'ACCEPTED'))`,
                ),
            )
            .orderBy(orders.readyAt);
        if (waiting.length)
            this.logger.debug(`Sweep retrying ${waiting.length} READY orders with no rider`);
        await this.each(
            waiting.map((o) => o.id),
            (id) => this.dispatch(id),
        );
    }

    /** One failing order must not stop the rest. */
    private async each(ids: string[], run: (id: string) => Promise<unknown>) {
        const queue = [...ids];
        const lane = async () => {
            for (let id = queue.shift(); id; id = queue.shift()) {
                await run(id).catch((error: Error) =>
                    this.logger.error(`Sweep of ${id} failed: ${error.stack}`),
                );
            }
        };
        await Promise.all(Array.from({ length: this.config.dispatchConcurrency }, lane));
    }
}
