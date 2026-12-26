import { Injectable, Logger } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { Database } from '../platform/db.js';
import { conflict, notFound } from '../platform/errors.js';
import { RedisService } from '../platform/redis.js';
import { offers, orderEvents, orders } from '../platform/schema.js';
import { lockOrder } from './offer-ledger.js';

@Injectable()
export class OffersService {
    private readonly logger = new Logger('Offers');

    constructor(
        private readonly database: Database,
        private readonly redis: RedisService,
    ) {}

    live(riderId: string) {
        return this.database.db
            .select({
                offer_id: offers.id,
                order_id: offers.orderId,
                distance_m: offers.distanceM,
                created_at: offers.createdAt,
                expires_at: offers.expiresAt,
                pickup: { lat: orders.pickupLat, lng: orders.pickupLng },
                dropoff: { lat: orders.dropoffLat, lng: orders.dropoffLng },
            })
            .from(offers)
            .innerJoin(orders, eq(orders.id, offers.orderId))
            .where(
                and(
                    eq(offers.riderId, riderId),
                    eq(offers.status, 'PENDING'),
                    sql`${offers.expiresAt} > now()`,
                ),
            )
            .orderBy(offers.createdAt);
    }

    /** The slot was reserved when the offer was made, so accepting never changes the rider's load. */
    async accept(riderId: string, offerId: string) {
        const { db } = this.database;
        // The same 404 for "missing" and "someone else's", so riders cannot probe other riders' offers.
        const [found] = await db
            .select({ orderId: offers.orderId })
            .from(offers)
            .where(and(eq(offers.id, offerId), eq(offers.riderId, riderId)));
        if (!found) {
            this.logger.log(`Rider ${riderId} tried to accept unknown offer ${offerId}`);
            throw notFound('Offer');
        }

        const changed = await db.transaction(async (tx) => {
            const order = await lockOrder(tx, found.orderId);
            const [offer] = await tx
                .select({
                    status: offers.status,
                    open: sql<boolean>`${offers.expiresAt} > clock_timestamp()`,
                })
                .from(offers)
                .where(eq(offers.id, offerId));
            if (offer!.status === 'ACCEPTED') return false;
            if (
                offer!.status !== 'PENDING' ||
                !offer!.open ||
                order!.status !== 'READY' ||
                order!.riderId
            ) {
                this.logger.log(
                    `Rider ${riderId} was too late for offer ${offerId}: offer ${offer!.status}` +
                        (offer!.open ? '' : ', past expiry') +
                        `, order ${order!.status}${order!.riderId ? ` with rider ${order!.riderId}` : ''}`,
                );
                throw conflict('OFFER_NOT_AVAILABLE', 'This offer has expired or been withdrawn');
            }
            await tx
                .update(offers)
                .set({ status: 'ACCEPTED', resolvedAt: sql`clock_timestamp()` })
                .where(eq(offers.id, offerId));
            await tx
                .update(orders)
                .set({ riderId, assignedAt: sql`clock_timestamp()` })
                .where(eq(orders.id, found.orderId));
            await tx.insert(orderEvents).values({
                orderId: found.orderId,
                type: 'RIDER_ASSIGNED',
                actorId: riderId,
                data: { offer_id: offerId },
            });
            return true;
        });
        if (changed) {
            this.logger.log(
                `Order ${found.orderId} assigned to rider ${riderId} (offer ${offerId})`,
            );
            await this.redis.orderChanged(found.orderId);
        } else {
            this.logger.debug(`Rider ${riderId} accepted offer ${offerId} again; already theirs`);
        }
        return {
            offer_id: offerId,
            order_id: found.orderId,
            rider_id: riderId,
            status: 'ACCEPTED' as const,
        };
    }
}
