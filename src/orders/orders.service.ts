import { createHash, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Actor } from '../auth/auth.decorators.js';
import { lockOrder, releaseLiveOffer, releaseRiderSlot } from '../dispatch/offer-ledger.js';
import { AppConfig } from '../platform/config.js';
import { Database } from '../platform/db.js';
import { forbidden, notFound, unprocessable } from '../platform/errors.js';
import { QueueService } from '../platform/queue.js';
import { RedisService } from '../platform/redis.js';
import {
    customers,
    idempotencyKeys,
    menuItems,
    offers,
    orderEvents,
    orders,
    restaurants,
    type OrderItem,
    type OrderRow,
    type OrderStatus,
} from '../platform/schema.js';
import { LocationsService } from '../riders/locations.service.js';
import { checkTransition, isParticipant } from './order-state.js';
import type { CreateOrderDto, OrderResponse } from './orders.dto.js';
import { etaSeconds, promiseSeconds } from './timing.js';

const STAMP: Partial<Record<OrderStatus, keyof OrderRow>> = {
    ACCEPTED: 'acceptedAt',
    READY: 'readyAt',
    PICKED_UP: 'pickedUpAt',
    DELIVERED: 'deliveredAt',
    CANCELLED: 'cancelledAt',
};

@Injectable()
export class OrdersService {
    constructor(
        private readonly database: Database,
        private readonly queue: QueueService,
        private readonly redis: RedisService,
        private readonly locations: LocationsService,
        private readonly config: AppConfig,
    ) {}

    /** The key row and the order commit together; a concurrent duplicate waits on the key, then reads the winner. */
    async create(
        actor: Actor,
        key: string,
        dto: CreateOrderDto,
    ): Promise<{ order: OrderRow; replayed: boolean }> {
        const requestHash = hashRequest(dto);
        return this.database.db.transaction(async (tx) => {
            const orderId = randomUUID();
            const claimed = await tx
                .insert(idempotencyKeys)
                .values({ customerId: actor.id, key, requestHash, orderId })
                .onConflictDoNothing()
                .returning();

            if (claimed.length === 0) {
                const [existing] = await tx
                    .select()
                    .from(idempotencyKeys)
                    .where(
                        and(eq(idempotencyKeys.customerId, actor.id), eq(idempotencyKeys.key, key)),
                    );
                if (existing!.requestHash !== requestHash) {
                    throw unprocessable(
                        'IDEMPOTENCY_KEY_REUSED',
                        'This Idempotency-Key was already used with a different request',
                    );
                }
                const [order] = await tx
                    .select()
                    .from(orders)
                    .where(eq(orders.id, existing!.orderId));
                return { order: order!, replayed: true };
            }

            const [restaurant] = await tx
                .select()
                .from(restaurants)
                .where(eq(restaurants.id, dto.restaurant_id));
            if (!restaurant) throw notFound('Restaurant');

            const [customer] = await tx.select().from(customers).where(eq(customers.id, actor.id));
            const dropoffLat = dto.dropoff?.lat ?? customer?.lat;
            const dropoffLng = dto.dropoff?.lng ?? customer?.lng;
            if (dropoffLat == null || dropoffLng == null) {
                throw unprocessable(
                    'DROPOFF_REQUIRED',
                    'Provide dropoff: this customer has no saved location',
                );
            }

            // Prices always come from the menu, never from the request.
            const menu = await tx
                .select()
                .from(menuItems)
                .where(
                    and(
                        eq(menuItems.restaurantId, restaurant.id),
                        inArray(
                            menuItems.id,
                            dto.items.map((i) => i.menu_item_id),
                        ),
                    ),
                );
            const byId = new Map(menu.filter((m) => m.available).map((m) => [m.id, m]));
            const missing = dto.items
                .filter((i) => !byId.has(i.menu_item_id))
                .map((i) => i.menu_item_id);
            if (missing.length > 0) {
                throw unprocessable(
                    'ITEM_UNAVAILABLE',
                    'Some items are not available at this restaurant',
                    { menu_item_ids: missing },
                );
            }
            const items: OrderItem[] = dto.items.map((i) => {
                const m = byId.get(i.menu_item_id)!;
                return {
                    menu_item_id: m.id,
                    name: m.name,
                    unit_price: m.price,
                    quantity: i.quantity,
                };
            });

            const route = {
                pickupLat: restaurant.lat,
                pickupLng: restaurant.lng,
                dropoffLat,
                dropoffLng,
                prepMinutes: restaurant.prepMinutes,
            };
            const placedAt = new Date();
            const [order] = await tx
                .insert(orders)
                .values({
                    id: orderId,
                    customerId: actor.id,
                    restaurantId: restaurant.id,
                    items,
                    ...route,
                    total: items.reduce((sum, i) => sum + i.unit_price * i.quantity, 0),
                    note: dto.note,
                    placedAt,
                    promisedAt: new Date(
                        placedAt.getTime() +
                            promiseSeconds(route, this.config.riderSpeedKmh) * 1000,
                    ),
                })
                .returning();
            await tx.insert(orderEvents).values({ orderId, type: 'PLACED', actorId: actor.id });
            return { order: order!, replayed: false };
        });
    }

    async updateStatus(
        actor: Actor,
        orderId: string,
        to: OrderStatus,
        reason?: string,
    ): Promise<OrderRow> {
        const { order, changed } = await this.database.db.transaction(async (tx) => {
            const current = await lockOrder(tx, orderId);
            if (!current) throw notFound('Order');
            if (checkTransition(current, to, actor) === 'noop')
                return { order: current, changed: false };

            if (to === 'CANCELLED') await releaseLiveOffer(tx, orderId, 'REVOKED');
            if (to === 'DELIVERED') await releaseRiderSlot(tx, current.riderId!);

            const [updated] = await tx
                .update(orders)
                .set({
                    status: to,
                    [STAMP[to]!]: sql`clock_timestamp()`,
                    ...(to === 'CANCELLED' && current.paymentStatus === 'PAID'
                        ? { paymentStatus: 'REFUND_DUE' as const }
                        : {}),
                })
                .where(eq(orders.id, orderId))
                .returning();
            await tx
                .insert(orderEvents)
                .values({ orderId, type: to, actorId: actor.id, data: reason ? { reason } : null });
            if (to === 'READY') await this.queue.enqueueDispatch(tx, orderId);
            return { order: updated!, changed: true };
        });
        if (changed) await this.redis.orderChanged(orderId);
        return order;
    }

    async find(orderId: string): Promise<OrderRow> {
        const [order] = await this.database.db.select().from(orders).where(eq(orders.id, orderId));
        if (!order) throw notFound('Order');
        return order;
    }

    /** Participants and admins, plus a rider deciding on a live offer. */
    async findVisible(actor: Actor, orderId: string): Promise<OrderRow> {
        const order = await this.find(orderId);
        if (isParticipant(order, actor)) return order;
        if (actor.role === 'rider') {
            const [offer] = await this.database.db
                .select({ id: offers.id })
                .from(offers)
                .where(
                    and(
                        eq(offers.orderId, orderId),
                        eq(offers.riderId, actor.id),
                        eq(offers.status, 'PENDING'),
                        sql`${offers.expiresAt} > now()`,
                    ),
                );
            if (offer) return order;
        }
        throw forbidden('You do not have access to this order');
    }

    /** Newest first. */
    async listFor(actor: Actor, limit = 20): Promise<OrderRow[]> {
        const own = {
            customer: eq(orders.customerId, actor.id),
            restaurant: eq(orders.restaurantId, actor.id),
            rider: eq(orders.riderId, actor.id),
            admin: undefined,
        }[actor.role];
        return this.database.db
            .select()
            .from(orders)
            .where(own)
            .orderBy(desc(orders.placedAt))
            .limit(limit);
    }

    async present(o: OrderRow): Promise<OrderResponse> {
        const active = o.riderId && (o.status === 'READY' || o.status === 'PICKED_UP');
        const rider = active ? await this.locations.last(o.riderId!) : null;
        return {
            id: o.id,
            status: o.status,
            total: o.total,
            currency: 'INR',
            payment_status: o.paymentStatus,
            customer_id: o.customerId,
            restaurant_id: o.restaurantId,
            rider_id: o.riderId,
            items: o.items,
            note: o.note,
            pickup: { lat: o.pickupLat, lng: o.pickupLng },
            dropoff: { lat: o.dropoffLat, lng: o.dropoffLng },
            eta_seconds: etaSeconds(o, rider, this.config.riderSpeedKmh),
            promised_at: o.promisedAt,
            placed_at: o.placedAt,
            paid_at: o.paidAt,
            accepted_at: o.acceptedAt,
            ready_at: o.readyAt,
            assigned_at: o.assignedAt,
            picked_up_at: o.pickedUpAt,
            delivered_at: o.deliveredAt,
            cancelled_at: o.cancelledAt,
        };
    }
}

/** Hashes the meaning of the request, so key order in the JSON does not matter. */
export const hashRequest = (dto: CreateOrderDto) =>
    createHash('sha256')
        .update(
            JSON.stringify([
                dto.restaurant_id.toLowerCase(),
                dto.items.map((i) => [i.menu_item_id.toLowerCase(), i.quantity]),
                dto.dropoff ? [dto.dropoff.lat, dto.dropoff.lng] : null,
                dto.note ?? null,
            ]),
        )
        .digest('hex');
