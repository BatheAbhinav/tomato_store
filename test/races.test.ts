import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import {
    NO_VIOLATIONS,
    north,
    sleep,
    startHarness,
    until,
    type Actor,
    type Harness,
} from './harness.js';

// Two full instances share one database, so locks are contended across processes' worth of pools.
let h: Harness;
beforeAll(
    async () =>
        void (h = await startHarness({
            redisDb: 3,
            instances: 2,
            env: { OFFER_TTL_SECONDS: '2', SWEEP_INTERVAL_MS: '100', DISPATCH_CONCURRENCY: '12' },
        })),
);
afterAll(() => h.stop());
beforeEach(() => h.redis.flushdb());
afterEach(async () => {
    expect(await h.violations()).toEqual(NO_VIOLATIONS);
    await h.sql(
        `UPDATE orders SET status = 'CANCELLED', cancelled_at = now() WHERE status = 'READY' AND rider_id IS NULL`,
    );
});

const firstOffer = (rider: Actor) => until(async () => (await h.offers(rider))[0], 'an offer');

it('50 orders become READY at once for 10 riders of capacity 2: exactly 20 are assigned', async () => {
    const {
        riders,
        restaurants: [s],
        customers: [c],
    } = await h.actors(10, 1, 1, 2);
    await Promise.all(riders.map((r, i) => h.ping(r, north(100 * (i + 1)))));
    const orders = await Promise.all(Array.from({ length: 50 }, () => h.accepted(c!, s!)));
    await Promise.all(orders.map((o) => h.status(o.id, s!, 'READY')));

    const assigned = async () =>
        (
            await h.sql('SELECT id FROM orders WHERE rider_id IS NOT NULL AND id = ANY($1)', [
                orders.map((o) => o.id),
            ])
        ).length;
    await until(
        async () => {
            await Promise.all(
                riders.map(async (r) =>
                    Promise.all(
                        (await h.offers(r)).flatMap((o) => [
                            h.accept(r, o.offer_id),
                            h.accept(r, o.offer_id),
                        ]),
                    ),
                ),
            );
            expect(await h.violations()).toEqual(NO_VIOLATIONS);
            return (await assigned()) >= 20;
        },
        '20 assignments',
        20_000,
    );
    await sleep(1000);
    expect(await assigned()).toBe(20);
    expect(
        await h.sql('SELECT id FROM riders WHERE id = ANY($1) AND active_load <> 2', [
            riders.map((r) => r.id),
        ]),
    ).toEqual([]);
});

it('20 parallel accepts of one offer assign it once', async () => {
    const {
        riders: [r],
        restaurants: [s],
        customers: [c],
    } = await h.actors(1);
    await h.ping(r!);
    const order = await h.accepted(c!, s!);
    await h.status(order.id, s!, 'READY');
    const offer = await firstOffer(r!);
    const replies = await Promise.all(
        Array.from({ length: 20 }, () => h.accept(r!, offer.offer_id)),
    );
    expect(new Set(replies.map((x) => x.status))).toEqual(new Set([200]));
    expect(
        await h.sql(`SELECT 1 FROM order_events WHERE order_id = $1 AND type = 'RIDER_ASSIGNED'`, [
            order.id,
        ]),
    ).toHaveLength(1);
});

it('accept racing cancel always settles one way', async () => {
    const {
        riders,
        restaurants: [s],
        customers: [c],
    } = await h.actors(15, 1, 1, 1);
    await Promise.all(riders.map((r) => h.ping(r)));
    const orders = await Promise.all(riders.map(() => h.accepted(c!, s!)));
    await Promise.all(orders.map((o) => h.status(o.id, s!, 'READY')));
    await Promise.all(
        riders.map(async (r) => {
            const offer = await firstOffer(r);
            const [accept, cancel] = await Promise.all([
                h.accept(r, offer.offer_id),
                h.status(offer.order_id, s!, 'CANCELLED'),
            ]);
            expect(cancel.status).toBe(200);
            expect([200, 409]).toContain(accept.status);
        }),
    );
    expect(
        await h.sql(
            `SELECT 1 FROM offers WHERE order_id = ANY($1) AND status IN ('PENDING', 'ACCEPTED')`,
            [orders.map((o) => o.id)],
        ),
    ).toHaveLength(0);
    expect(
        await h.sql('SELECT 1 FROM riders WHERE id = ANY($1) AND active_load <> 0', [
            riders.map((r) => r.id),
        ]),
    ).toHaveLength(0);
});

it('accept racing expiry never leaves an order with two riders', async () => {
    const {
        riders,
        restaurants: [s],
        customers: [c],
    } = await h.actors(24, 1, 1, 1);
    await Promise.all(riders.map((r) => h.ping(r)));
    const orders = await Promise.all(riders.slice(0, 12).map(() => h.accepted(c!, s!)));
    await Promise.all(orders.map((o) => h.status(o.id, s!, 'READY')));
    const ids = orders.map((o) => o.id);
    const pending = await until(async () => {
        const rows = await h.sql(
            `SELECT id, rider_id, order_id, expires_at FROM offers WHERE status = 'PENDING' AND order_id = ANY($1)`,
            [ids],
        );
        return rows.length === 12 && rows;
    }, '12 offers');
    // Expiry is judged by the database clock, which can run ahead of or behind this machine's.
    const [{ db_ms }] = await h.sql('SELECT extract(epoch FROM clock_timestamp()) * 1000 AS db_ms');
    const skew = Number(db_ms) - Date.now();
    // Spread the accepts across the moment of expiry.
    const replies = await Promise.all(
        pending.map(async (o, i) => {
            await sleep(
                Math.max(0, new Date(o.expires_at).getTime() - skew - Date.now() + (i - 6) * 10),
            );
            return {
                offer: o,
                reply: await h.accept(
                    riders.find((r) => r.id === o.rider_id)!,
                    o.id,
                ),
            };
        }),
    );
    for (const { offer, reply } of replies) {
        const [order] = await h.sql('SELECT rider_id FROM orders WHERE id = $1', [offer.order_id]);
        expect([200, 409]).toContain(reply.status);
        if (reply.status === 200) expect(order.rider_id).toBe(offer.rider_id);
    }
    expect(new Set(replies.map((r) => r.reply.status)).size).toBe(2);
});
