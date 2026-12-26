import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { HERE, NO_VIOLATIONS, north, sleep, startHarness, until, type Harness } from './harness.js';

let h: Harness;
beforeAll(
    async () =>
        void (h = await startHarness({
            redisDb: 7,
            env: { OFFER_TTL_SECONDS: '2', RIDER_OFFLINE_SECONDS: '4' },
        })),
);
afterAll(() => h.stop());
// Riders from one test must not serve the next.
beforeEach(() => h.redis.flushdb());
afterEach(async () => {
    expect(await h.violations()).toEqual(NO_VIOLATIONS);
    await h.sql(
        `UPDATE orders SET status = 'CANCELLED', cancelled_at = now() WHERE status = 'READY' AND rider_id IS NULL`,
    );
});

it('skips riders who are too far away or silent, and waits for one to appear', async () => {
    const {
        riders: [distant, silent, late],
        restaurants: [s],
        customers: [c],
    } = await h.actors(3);
    await h.ping(silent!, HERE);
    expect((await h.call('GET', `/api/riders/${silent!.id}`, silent!)).body.online).toBe(true);
    await sleep(4100);
    await h.ping(distant!, north(6000));
    expect((await h.call('GET', `/api/riders/${silent!.id}`, silent!)).body.online).toBe(false);
    const order = await h.accepted(c!, s!);
    await h.status(order.id, s!, 'READY');
    await sleep(1500);
    expect(await h.sql('SELECT 1 FROM offers WHERE order_id = $1', [order.id])).toHaveLength(0);
    expect(
        await until(
            async () => (await h.redis.zcard('riders:geo')) === 1,
            'the silent rider to be removed',
        ),
    ).toBe(true);
    await h.ping(late!, north(500));
    const [offer] = await until(
        async () => (await h.offers(late!)).length > 0 && h.offers(late!),
        'an offer to the late arrival',
    );
    expect(offer!.order_id).toBe(order.id);
});
