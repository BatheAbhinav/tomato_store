import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { HERE, NO_VIOLATIONS, north, startHarness, until, type Harness } from './harness.js';

let h: Harness;
beforeAll(
    async () =>
        void (h = await startHarness({
            redisDb: 6,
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

it('recovers when every queued job is lost', async () => {
    const {
        riders: [r1, r2],
        restaurants: [s],
        customers: [c],
    } = await h.actors(2);
    await h.ping(r1!, north(100));
    const order = await h.accepted(c!, s!);
    // As if the worker died holding the jobs: only the sweeper is left.
    await h.sql(
        `CREATE FUNCTION lose_job() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`,
    );
    const [table] = await h.sql(
        `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'pgboss' AND c.relname = 'job'`,
    );
    expect(table).toBeTruthy();
    const parts = await h.sql(
        `SELECT inhrelid::regclass::text AS t FROM pg_inherits WHERE inhparent = 'pgboss.job'::regclass`,
    );
    for (const { t } of parts)
        await h.sql(
            `CREATE TRIGGER lose_job BEFORE INSERT ON ${t} FOR EACH ROW EXECUTE FUNCTION lose_job()`,
        );
    try {
        await h.status(order.id, s!, 'READY');
        await until(async () => (await h.offers(r1!)).length > 0, 'the sweeper to dispatch');
        await until(async () => {
            await h.ping(r2!, north(400));
            return (await h.offers(r2!)).length > 0;
        }, 'the sweeper to expire and re-offer');
    } finally {
        await h.sql('DROP FUNCTION lose_job() CASCADE');
    }
});
