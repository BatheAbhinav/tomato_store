import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { startHarness, type Harness } from './harness.js';

// Tiny limits, so each one is reached in a handful of requests.
let h: Harness;
beforeAll(
    async () =>
        void (h = await startHarness({
            redisDb: 8,
            env: {
                RATE_LIMIT_PER_MINUTE: '5',
                RATE_LIMIT_LOGIN_PER_MINUTE: '3',
                RATE_LIMIT_REGISTER_PER_MINUTE: '2',
                RATE_LIMIT_SUPPORT_PER_MINUTE: '2',
            },
        })),
);
afterAll(() => h.stop());
beforeEach(() => h.redis.flushdb());

it('limits each caller on each route, with the usual error shape', async () => {
    const {
        restaurants: [s],
        customers: [c1, c2],
    } = await h.actors(0, 1, 2);
    const menu = (who = c1!) => h.call('GET', `/api/restaurants/${s!.id}/menu`, who);

    const replies = [];
    for (let i = 0; i < 6; i++) replies.push(await menu());
    expect(replies.slice(0, 5).map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(replies[0]!.headers.get('x-ratelimit-limit')).toBe('5');

    const limited = replies[5]!;
    expect(limited.status).toBe(429);
    expect(limited.body.error).toMatchObject({
        code: 'RATE_LIMITED',
        details: { limit_per_minute: 5 },
    });
    expect(limited.body.error.request_id).toBeTruthy();
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);

    // Another caller, and another route for the same caller, have their own counts.
    expect((await menu(c2!)).status).toBe(200);
    expect((await h.call('GET', `/api/orders/${randomUUID()}`, c1!)).status).toBe(404);
});

it('limits password guesses per account, not for everyone on the IP', async () => {
    const register = (email: string) =>
        h.call('POST', '/api/auth/register', null, {
            role: 'customer',
            name: 'Rate test',
            email,
            password: 'correct-horse-battery',
            location: { lat: 12.97, lng: 77.59 },
        });
    expect((await register('a@rate.test')).status).toBe(201);
    expect((await register('b@rate.test')).status).toBe(201);
    expect((await register('c@rate.test')).status).toBe(429);

    const login = (email: string, password = 'wrong-password') =>
        h.call('POST', '/api/auth/login', null, { email, password });
    for (let i = 0; i < 3; i++) expect((await login('a@rate.test')).status).toBe(401);
    expect((await login('a@rate.test', 'correct-horse-battery')).status).toBe(429);
    expect((await login('b@rate.test', 'correct-horse-battery')).status).toBe(200);
});

it('keeps support questions to their own, lower limit', async () => {
    const {
        customers: [c],
    } = await h.actors(0, 0, 1);
    const ask = () => h.call('POST', '/api/support/ask', c!, { question: 'where is my food?' });
    expect((await ask()).status).toBe(200);
    expect((await ask()).status).toBe(200);
    expect((await ask()).status).toBe(429);
});

it('never limits health checks, payment webhooks or the test hook', async () => {
    for (let i = 0; i < 8; i++) expect((await h.call('GET', '/health')).status).toBe(200);
    for (let i = 0; i < 8; i++) {
        const event = { id: `evt_${i}`, type: 'refund.created', data: {} };
        expect((await h.webhook(event)).status).toBe(200);
    }
    for (let i = 0; i < 8; i++) await h.actors(1);
});
