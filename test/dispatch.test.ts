import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { NO_VIOLATIONS, north, startHarness, until, type Harness } from './harness.js';

let h: Harness;
beforeAll(
    async () =>
        void (h = await startHarness({
            redisDb: 2,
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

it('offers to the nearest rider, then runs through to delivery', async () => {
    const {
        riders: [far, near],
        restaurants: [s],
        customers: [c],
    } = await h.actors(2);
    await h.ping(far!, north(2000));
    await h.ping(near!, north(300));
    const order = await h.accepted(c!, s!);
    const readyAt = Date.now();
    await h.status(order.id, s!, 'READY');
    const [offer] = await until(
        async () => (await h.offers(near!)).length > 0 && h.offers(near!),
        'an offer',
    );
    expect(Date.now() - readyAt).toBeLessThan(1500);
    expect(offer!.order_id).toBe(order.id);
    expect(await h.offers(far!)).toEqual([]);

    expect((await h.accept(far!, offer!.offer_id)).status).toBe(404);
    expect(
        (await h.call('POST', `/api/riders/${near!.id}/offers/${offer!.offer_id}/accept`, far!))
            .status,
    ).toBe(403);
    expect((await h.accept(near!, offer!.offer_id)).status).toBe(200);
    expect((await h.accept(near!, offer!.offer_id)).status).toBe(200);
    expect((await h.status(order.id, far!, 'PICKED_UP')).status).toBe(403);
    expect((await h.status(order.id, near!, 'PICKED_UP')).body.status).toBe('PICKED_UP');
    expect((await h.status(order.id, near!, 'DELIVERED')).body).toMatchObject({
        status: 'DELIVERED',
        eta_seconds: 0,
    });
    expect((await h.call('GET', `/api/riders/${near!.id}`, near!)).body.active_load).toBe(0);
});

it('moves an unanswered offer to the next rider, then starts a new round', async () => {
    const {
        riders: [first, second],
        restaurants: [s],
        customers: [c],
    } = await h.actors(2);
    const pings = setInterval(
        () => void Promise.all([h.ping(first!, north(100)), h.ping(second!, north(900))]),
        1000,
    );
    try {
        await Promise.all([h.ping(first!, north(100)), h.ping(second!, north(900))]);
        const order = await h.accepted(c!, s!);
        await h.status(order.id, s!, 'READY');
        const [lapsed] = await until(
            async () => (await h.offers(first!)).length > 0 && h.offers(first!),
            'the first offer',
        );
        await until(async () => (await h.offers(second!)).length > 0, 'the second offer', 5000);
        const late = await h.accept(first!, lapsed!.offer_id);
        expect([late.status, late.body.error.code]).toEqual([409, 'OFFER_NOT_AVAILABLE']);
        const [again] = await until(
            async () => (await h.offers(first!)).length > 0 && h.offers(first!),
            'a second round',
            8000,
        );
        expect((await h.accept(first!, again!.offer_id)).status).toBe(200);
    } finally {
        clearInterval(pings);
    }
});

it('frees the rider when the restaurant cancels', async () => {
    const {
        riders: [r],
        restaurants: [s],
        customers: [c],
    } = await h.actors(1, 1, 1, 1);
    await h.ping(r!);
    const order = await h.accepted(c!, s!);
    await h.status(order.id, s!, 'READY');
    const [offer] = await until(
        async () => (await h.offers(r!)).length > 0 && h.offers(r!),
        'an offer',
    );
    expect((await h.accept(r!, offer!.offer_id)).status).toBe(200);
    expect((await h.status(order.id, s!, 'CANCELLED')).status).toBe(200);
    expect((await h.status(order.id, r!, 'PICKED_UP')).status).toBe(409);
    expect((await h.call('GET', `/api/riders/${r!.id}`, r!)).body.active_load).toBe(0);
});
