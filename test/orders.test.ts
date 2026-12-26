import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../src/platform/db.js';
import { QueueService } from '../src/platform/queue.js';
import { startHarness, type Actor, type Harness } from './harness.js';

let h: Harness;
let customer: Actor, other: Actor, restaurant: Actor, rider: Actor;
beforeAll(async () => {
    h = await startHarness({
        redisDb: 1,
        env: { ADMIN_EMAIL: 'admin@test.dev', ADMIN_PASSWORD: 'admin-password' },
    });
    const a = await h.actors(1, 1, 2);
    [customer, other] = a.customers as [Actor, Actor];
    restaurant = a.restaurants[0]!;
    rider = a.riders[0]!;
});
afterAll(() => h.stop());

const code = (r: { body: any }) => r.body.error.code;

describe('auth and errors', () => {
    it('registers, logs in and refuses admin sign-up', async () => {
        const user = { email: 'A@test.dev', password: 'password1', name: 'A', role: 'customer' };
        expect((await h.call('POST', '/api/auth/register', null, user)).status).toBe(201);
        expect(code(await h.call('POST', '/api/auth/register', null, user))).toBe('EMAIL_TAKEN');
        expect(
            (
                await h.call('POST', '/api/auth/login', null, {
                    email: 'a@test.dev',
                    password: 'password1',
                })
            ).body.token,
        ).toBeTruthy();
        expect(
            code(
                await h.call('POST', '/api/auth/login', null, {
                    email: 'a@test.dev',
                    password: 'wrong-one',
                }),
            ),
        ).toBe('INVALID_CREDENTIALS');
        expect(
            (
                await h.call('POST', '/api/auth/register', null, {
                    ...user,
                    email: 'b@test.dev',
                    role: 'admin',
                })
            ).status,
        ).toBe(400);
        expect(
            (
                await h.call('POST', '/api/auth/login', null, {
                    email: 'admin@test.dev',
                    password: 'admin-password',
                })
            ).body.role,
        ).toBe('admin');
    });
    it('uses one error shape everywhere', async () => {
        const replies = await Promise.all([
            h.call('GET', `/api/orders/${randomUUID()}`),
            h.call('GET', '/nope', customer),
            h.call('GET', '/api/orders/not-a-uuid', customer),
            h.call('GET', `/api/orders/${randomUUID()}`, customer),
            h.call('POST', '/api/orders', customer, '{broken', { 'idempotency-key': 'x' }),
            h.call('POST', '/api/orders', rider, {}, { 'idempotency-key': 'x' }),
            h.call('POST', '/api/orders', customer, { items: [] }, { 'idempotency-key': 'x' }),
        ]);
        expect(replies.map((r) => r.status)).toEqual([401, 404, 400, 404, 400, 403, 400]);
        for (const r of replies)
            expect(Object.keys(r.body.error).sort()).toEqual([
                'code',
                'details',
                'message',
                'request_id',
            ]);
    });
    it('serves OpenAPI at /docs', async () => {
        expect((await fetch(`${h.urls[0]}/docs`)).status).toBe(200);
        const { body } = await h.call('GET', '/docs/openapi.json');
        for (const path of [
            '/api/orders',
            '/api/orders/{id}',
            '/api/orders/{id}/status',
            '/api/orders/{id}/track',
            '/api/riders/{id}/location',
            '/api/riders/{id}/offers',
            '/api/riders/{id}/offers/{offerId}/accept',
            '/api/payments/webhook',
            '/api/support/ask',
            '/api/eval/actors',
        ])
            expect(body.paths).toHaveProperty(path);
    });
});

describe('order creation', () => {
    it('prices from the menu and is private to its participants', async () => {
        const { status, body } = await h.place(customer, restaurant);
        expect(status).toBe(201);
        expect(body).toMatchObject({
            status: 'PLACED',
            payment_status: 'UNPAID',
            total: body.items[0].unit_price * 2,
        });
        expect((await h.call('GET', `/api/orders/${body.id}`, customer)).body.id).toBe(body.id);
        for (const outsider of [other, rider])
            expect((await h.call('GET', `/api/orders/${body.id}`, outsider)).status).toBe(403);
    });
    it('creates one order for 20 parallel requests with the same key', async () => {
        const key = randomUUID();
        const replies = await Promise.all(
            Array.from({ length: 20 }, () => h.place(customer, restaurant, key)),
        );
        expect(new Set(replies.map((r) => r.status))).toEqual(new Set([201]));
        expect(new Set(replies.map((r) => r.body.id)).size).toBe(1);
        expect(replies.filter((r) => r.headers.get('idempotency-replayed')).length).toBe(19);
        const reused = await h.call(
            'POST',
            '/api/orders',
            customer,
            {
                restaurant_id: restaurant.id,
                items: [{ menu_item_id: replies[0]!.body.items[0].menu_item_id, quantity: 9 }],
            },
            { 'idempotency-key': key },
        );
        expect([reused.status, code(reused)]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
        // Keys belong to a customer, so someone else can use the same one.
        expect((await h.place(other, restaurant, key)).body.id).not.toBe(replies[0]!.body.id);
    });
    it('needs a key and real items', async () => {
        const body = {
            restaurant_id: restaurant.id,
            items: [{ menu_item_id: randomUUID(), quantity: 1 }],
        };
        expect(code(await h.call('POST', '/api/orders', customer, body))).toBe(
            'IDEMPOTENCY_KEY_REQUIRED',
        );
        expect(
            code(await h.call('POST', '/api/orders', customer, body, { 'idempotency-key': 'k1' })),
        ).toBe('ITEM_UNAVAILABLE');
    });
});

describe('payments', () => {
    it('gates acceptance, and leaves the order PLACED once paid', async () => {
        const { body: order } = await h.place(customer, restaurant);
        const early = await h.status(order.id, restaurant, 'ACCEPTED');
        expect([early.status, code(early)]).toEqual([409, 'PAYMENT_REQUIRED']);
        expect((await h.pay(order)).body.outcome).toBe('PAID');
        expect((await h.call('GET', `/api/orders/${order.id}`, customer)).body).toMatchObject({
            status: 'PLACED',
            payment_status: 'PAID',
        });
        expect((await h.status(order.id, restaurant, 'ACCEPTED')).body.status).toBe('ACCEPTED');
        expect((await h.status(order.id, restaurant, 'ACCEPTED')).status).toBe(200);
    });
    it('rejects forged, stale and mismatched events without effect', async () => {
        const { body: order } = await h.place(customer, restaurant);
        const event = {
            id: 'evt_bad',
            type: 'payment.succeeded',
            data: { order_id: order.id, amount: order.total },
        };
        const now = Math.floor(Date.now() / 1000);
        expect((await h.webhook(event, { secret: 'wrong' })).status).toBe(401);
        expect((await h.webhook(event, { at: now - 301 })).status).toBe(401);
        expect((await h.webhook(event, { signature: 'junk' })).status).toBe(401);
        expect((await h.webhook({ junk: true }, { secret: 'wrong' })).status).toBe(401);
        expect(
            code(await h.webhook({ ...event, data: { ...event.data, amount: order.total - 1 } })),
        ).toBe('AMOUNT_MISMATCH');
        expect((await h.call('GET', `/api/orders/${order.id}`, customer)).body.payment_status).toBe(
            'UNPAID',
        );
        // The rejected event did not burn its id.
        expect((await h.webhook(event)).body.outcome).toBe('PAID');
    });
    it('applies an event once under 20 parallel deliveries', async () => {
        const { body: order } = await h.place(customer, restaurant);
        const replies = await Promise.all(
            Array.from({ length: 20 }, () => h.pay(order, `evt_${order.id}`)),
        );
        expect(replies.every((r) => r.status === 200)).toBe(true);
        expect(replies.filter((r) => r.body.outcome === 'PAID').length).toBe(1);
        expect(
            await h.sql(
                `SELECT 1 FROM order_events WHERE order_id = $1 AND type = 'PAYMENT_SUCCEEDED'`,
                [order.id],
            ),
        ).toHaveLength(1);
    });
    it('marks payment on a cancelled order for refund and ignores other event types', async () => {
        const { body: order } = await h.place(customer, restaurant);
        expect((await h.status(order.id, customer, 'CANCELLED')).body.status).toBe('CANCELLED');
        expect((await h.pay(order)).body.outcome).toBe('REFUND_DUE');
        expect((await h.call('GET', `/api/orders/${order.id}`, customer)).body).toMatchObject({
            status: 'CANCELLED',
            payment_status: 'REFUND_DUE',
        });
        expect(
            (await h.webhook({ id: 'evt_x', type: 'payment.failed', data: {} })).body.outcome,
        ).toBe('IGNORED');
    });
});

describe('status changes', () => {
    it('rejects skipped steps and wrong roles', async () => {
        const { body: order } = await h.place(customer, restaurant);
        for (const next of ['READY', 'DELIVERED'])
            expect((await h.status(order.id, restaurant, next)).status).toBe(409);
        expect((await h.status(order.id, customer, 'ACCEPTED')).status).toBe(403);
        expect((await h.status(order.id, rider, 'PICKED_UP')).status).toBe(403);
        expect((await h.status(order.id, restaurant, 'NONSENSE')).status).toBe(400);
    });
    it('stops customers cancelling once food is ready', async () => {
        const order = await h.accepted(customer, restaurant);
        await h.status(order.id, restaurant, 'READY');
        expect(code(await h.status(order.id, customer, 'CANCELLED'))).toBe(
            'CANCELLATION_NOT_ALLOWED',
        );
        expect((await h.status(order.id, restaurant, 'CANCELLED')).body).toMatchObject({
            status: 'CANCELLED',
            payment_status: 'REFUND_DUE',
        });
    });
});

it('drops the dispatch job when its transaction rolls back', async () => {
    const id = randomUUID();
    await expect(
        h.app.get(Database).db.transaction(async (tx) => {
            await h.app.get(QueueService).enqueueDispatch(tx, id);
            const inside = await tx.execute(
                sql`SELECT count(*)::int AS n FROM pgboss.job WHERE data->>'orderId' = ${id}`,
            );
            expect(inside.rows[0]).toEqual({ n: 1 });
            throw new Error('roll back');
        }),
    ).rejects.toThrow('roll back');
    expect(await h.sql(`SELECT 1 FROM pgboss.job WHERE data->>'orderId' = $1`, [id])).toHaveLength(
        0,
    );
});
