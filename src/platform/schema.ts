import { sql } from 'drizzle-orm';
import {
    bigserial,
    boolean,
    check,
    doublePrecision,
    index,
    integer,
    jsonb,
    pgEnum,
    pgTable,
    primaryKey,
    text,
    timestamp,
    uniqueIndex,
    uuid,
} from 'drizzle-orm/pg-core';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const ORDER_STATUSES = [
    'PLACED',
    'ACCEPTED',
    'READY',
    'PICKED_UP',
    'DELIVERED',
    'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const roleEnum = pgEnum('role', ROLES);
export const orderStatus = pgEnum('order_status', ORDER_STATUSES);
export const paymentStatus = pgEnum('payment_status', ['UNPAID', 'PAID', 'REFUND_DUE']);
export const offerStatus = pgEnum('offer_status', ['PENDING', 'ACCEPTED', 'EXPIRED', 'REVOKED']);

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const users = pgTable('users', {
    id: uuid('id').primaryKey().defaultRandom(),
    role: roleEnum('role').notNull(),
    name: text('name').notNull(),
    email: text('email').unique(),
    passwordHash: text('password_hash'),
    createdAt: ts('created_at').notNull().defaultNow(),
});

const userId = () =>
    uuid('id')
        .primaryKey()
        .references(() => users.id);

export const restaurants = pgTable('restaurants', {
    id: userId(),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    prepMinutes: integer('prep_minutes').notNull().default(15),
});

export const menuItems = pgTable(
    'menu_items',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        restaurantId: uuid('restaurant_id')
            .notNull()
            .references(() => restaurants.id),
        name: text('name').notNull(),
        price: integer('price').notNull(),
        available: boolean('available').notNull().default(true),
    },
    (t) => [
        index('menu_items_restaurant_idx').on(t.restaurantId),
        check('menu_items_price_positive', sql`${t.price} > 0`),
    ],
);

export const customers = pgTable('customers', {
    id: userId(),
    lat: doublePrecision('lat'),
    lng: doublePrecision('lng'),
});

export const riders = pgTable(
    'riders',
    {
        id: userId(),
        capacity: integer('capacity').notNull().default(2),
        /** Live offers plus undelivered orders. A pending offer already reserves its slot. */
        activeLoad: integer('active_load').notNull().default(0),
    },
    (t) => [
        check(
            'riders_load_within_capacity',
            sql`${t.activeLoad} >= 0 AND ${t.activeLoad} <= ${t.capacity}`,
        ),
    ],
);

export interface OrderItem {
    menu_item_id: string;
    name: string;
    unit_price: number;
    quantity: number;
}

export const orders = pgTable(
    'orders',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        customerId: uuid('customer_id')
            .notNull()
            .references(() => customers.id),
        restaurantId: uuid('restaurant_id')
            .notNull()
            .references(() => restaurants.id),
        riderId: uuid('rider_id').references(() => riders.id),
        status: orderStatus('status').notNull().default('PLACED'),
        items: jsonb('items').$type<OrderItem[]>().notNull(),
        /** Integer minor units (paise). */
        total: integer('total').notNull(),
        note: text('note'),
        paymentStatus: paymentStatus('payment_status').notNull().default('UNPAID'),
        pickupLat: doublePrecision('pickup_lat').notNull(),
        pickupLng: doublePrecision('pickup_lng').notNull(),
        dropoffLat: doublePrecision('dropoff_lat').notNull(),
        dropoffLng: doublePrecision('dropoff_lng').notNull(),
        prepMinutes: integer('prep_minutes').notNull(),
        promisedAt: ts('promised_at').notNull(),
        /** A round ends when every reachable rider has been offered the order once. */
        dispatchRound: integer('dispatch_round').notNull().default(1),
        placedAt: ts('placed_at').notNull().defaultNow(),
        paidAt: ts('paid_at'),
        acceptedAt: ts('accepted_at'),
        readyAt: ts('ready_at'),
        assignedAt: ts('assigned_at'),
        pickedUpAt: ts('picked_up_at'),
        deliveredAt: ts('delivered_at'),
        cancelledAt: ts('cancelled_at'),
    },
    (t) => [
        index('orders_customer_idx').on(t.customerId, t.placedAt),
        index('orders_restaurant_idx').on(t.restaurantId, t.placedAt),
        index('orders_rider_idx').on(t.riderId),
        index('orders_placed_idx').on(t.placedAt),
        index('orders_awaiting_rider_idx')
            .on(t.readyAt)
            .where(sql`${t.status} = 'READY' AND ${t.riderId} IS NULL`),
        check('orders_total_positive', sql`${t.total} > 0`),
        check('orders_paid_before_accept', sql`${t.acceptedAt} IS NULL OR ${t.paidAt} IS NOT NULL`),
    ],
);

export const orderEvents = pgTable(
    'order_events',
    {
        id: bigserial('id', { mode: 'number' }).primaryKey(),
        orderId: uuid('order_id')
            .notNull()
            .references(() => orders.id),
        type: text('type').notNull(),
        actorId: uuid('actor_id'),
        data: jsonb('data').$type<Record<string, unknown>>(),
        createdAt: ts('created_at').notNull().defaultNow(),
    },
    (t) => [index('order_events_order_idx').on(t.orderId, t.id)],
);

export const idempotencyKeys = pgTable(
    'idempotency_keys',
    {
        customerId: uuid('customer_id').notNull(),
        key: text('key').notNull(),
        requestHash: text('request_hash').notNull(),
        orderId: uuid('order_id').notNull(),
        createdAt: ts('created_at').notNull().defaultNow(),
    },
    (t) => [primaryKey({ columns: [t.customerId, t.key] })],
);

export const offers = pgTable(
    'offers',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        orderId: uuid('order_id')
            .notNull()
            .references(() => orders.id),
        riderId: uuid('rider_id')
            .notNull()
            .references(() => riders.id),
        round: integer('round').notNull(),
        status: offerStatus('status').notNull().default('PENDING'),
        distanceM: integer('distance_m').notNull(),
        createdAt: ts('created_at').notNull().defaultNow(),
        expiresAt: ts('expires_at').notNull(),
        resolvedAt: ts('resolved_at'),
    },
    (t) => [
        /** The database itself refuses a second live offer or a second rider for one order. */
        uniqueIndex('offers_one_live_per_order')
            .on(t.orderId)
            .where(sql`${t.status} IN ('PENDING', 'ACCEPTED')`),
        index('offers_order_idx').on(t.orderId, t.round),
        index('offers_rider_pending_idx')
            .on(t.riderId)
            .where(sql`${t.status} = 'PENDING'`),
        index('offers_pending_expiry_idx')
            .on(t.expiresAt)
            .where(sql`${t.status} = 'PENDING'`),
    ],
);

export const paymentEvents = pgTable('payment_events', {
    id: text('id').primaryKey(),
    orderId: uuid('order_id')
        .notNull()
        .references(() => orders.id),
    amount: integer('amount').notNull(),
    outcome: text('outcome').notNull(),
    receivedAt: ts('received_at').notNull().defaultNow(),
});

export type OrderRow = typeof orders.$inferSelect;
export type OfferRow = typeof offers.$inferSelect;
