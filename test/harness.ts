import 'reflect-metadata';
import { createHmac, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { runMigrations } from '../src/platform/migrate.js';

const PG = process.env.TEST_PG_URL ?? 'postgres://tomato:tomato@localhost:55432';
const REDIS = process.env.TEST_REDIS_URL ?? 'redis://localhost:56379';
export const SECRET = process.env.WEBHOOK_SECRET;
export const HERE = { lat: 12.9716, lng: 77.5946 };
/** A point this many metres north of HERE. */
export const north = (metres: number) => ({ lat: HERE.lat + metres / 111_195, lng: HERE.lng });
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface Reply<T = any> {
    status: number;
    body: T;
    headers: Headers;
}
export interface Actor {
    id: string;
    token: string;
}

/** Real Postgres and Redis. Each test file passes its own Redis index and gets its own database. */
export async function startHarness(options: {
    redisDb: number;
    env?: Record<string, string>;
    instances?: number;
    customize?: (b: TestingModuleBuilder) => TestingModuleBuilder;
}) {
    const name = `tomato_test_${options.redisDb}`;
    const admin = new pg.Client({ connectionString: `${PG}/postgres` });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();

    const redis = new Redis(`${REDIS}/${options.redisDb}`);
    await redis.flushdb();
    Object.assign(process.env, {
        DATABASE_URL: `${PG}/${name}`,
        REDIS_URL: `${REDIS}/${options.redisDb}`,
        JWT_SECRET: 'test-secret-test-secret',
        WEBHOOK_SECRET: SECRET,
        EVAL_ENABLED: 'true',
        ROLE: 'all',
        SWEEP_INTERVAL_MS: '500',
        DB_POOL_MAX: '10',
        GEMINI_API_KEY: '',
        ...options.env,
    });
    await runMigrations(process.env.DATABASE_URL!);

    const apps: NestExpressApplication[] = [];
    const urls: string[] = [];
    for (let i = 0; i < (options.instances ?? 1); i++) {
        const builder = Test.createTestingModule({ imports: [AppModule] });
        const module = await (options.customize?.(builder) ?? builder).compile();
        const app = module.createNestApplication<NestExpressApplication>({
            rawBody: true,
            logger: ['error'],
        });
        configureApp(app);
        await app.listen(0, '127.0.0.1');
        apps.push(app);
        urls.push(`http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`);
    }
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    let turn = 0;

    async function call<T = any>(
        method: string,
        path: string,
        actor?: Actor | null,
        body?: unknown,
        headers: Record<string, string> = {},
    ): Promise<Reply<T>> {
        // Requests rotate over the instances, as they would behind a load balancer.
        const res = await fetch(urls[turn++ % urls.length] + path, {
            method,
            headers: {
                ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
                ...(actor ? { authorization: `Bearer ${actor.token}` } : {}),
                ...headers,
            },
            body:
                body === undefined
                    ? undefined
                    : typeof body === 'string'
                        ? body
                        : JSON.stringify(body),
        });
        const text = await res.text();
        return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
    }

    const h = {
        app: apps[0]!,
        apps,
        urls,
        pool,
        redis,
        call,
        sql: async <T extends pg.QueryResultRow = any>(text: string, values: unknown[] = []) =>
            (await pool.query<T>(text, values)).rows,
        actors: async (riders: number, restaurants = 1, customers = 1, rider_capacity = 2) => {
            const { status, body } = await call('POST', '/api/eval/actors', null, {
                riders,
                restaurants,
                customers,
                near: HERE,
                rider_capacity,
            });
            if (status !== 200) throw new Error(JSON.stringify(body));
            return body as {
                riders: (Actor & { capacity: number })[];
                restaurants: Actor[];
                customers: Actor[];
            };
        },
        ping: (rider: Actor, at = HERE) =>
            call('POST', `/api/riders/${rider.id}/location`, rider, at),
        place: async (customer: Actor, restaurant: Actor, key = randomUUID()) => {
            const menu = await call('GET', `/api/restaurants/${restaurant.id}/menu`, customer);
            return call(
                'POST',
                '/api/orders',
                customer,
                {
                    restaurant_id: restaurant.id,
                    items: [{ menu_item_id: menu.body.items[0].id, quantity: 2 }],
                },
                { 'idempotency-key': key },
            );
        },
        webhook: (
            event: unknown,
            opts: { secret?: string; at?: number; signature?: string } = {},
        ) => {
            const raw = JSON.stringify(event);
            const t = opts.at ?? Math.floor(Date.now() / 1000);
            const v1 = createHmac('sha256', opts.secret ?? SECRET)
                .update(`${t}.${raw}`)
                .digest('hex');
            return call('POST', '/api/payments/webhook', null, raw, {
                'x-signature': opts.signature ?? `t=${t},v1=${v1}`,
            });
        },
        pay: (order: { id: string; total: number }, id = `evt_${randomUUID()}`) =>
            h.webhook({
                id,
                type: 'payment.succeeded',
                data: { order_id: order.id, amount: order.total },
            }),
        status: (orderId: string, actor: Actor, status: string) =>
            call('POST', `/api/orders/${orderId}/status`, actor, { status }),
        /** Places, pays and accepts an order; READY is left to the test. */
        accepted: async (customer: Actor, restaurant: Actor) => {
            const { body: order } = await h.place(customer, restaurant);
            await h.pay(order);
            const res = await h.status(order.id, restaurant, 'ACCEPTED');
            if (res.status !== 200) throw new Error(JSON.stringify(res.body));
            return order as { id: string; total: number };
        },
        offers: async (rider: Actor) =>
            (await call('GET', `/api/riders/${rider.id}/offers`, rider)).body.offers as {
                offer_id: string;
                order_id: string;
            }[],
        accept: (rider: Actor, offerId: string) =>
            call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, rider),
        /** Breaches of the two core rules. Must always be empty. */
        violations: async () => ({
            ordersWithTwoRiders: await h.sql(
                `SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1`,
            ),
            wrongRider: await h.sql(
                `SELECT o.id FROM orders o JOIN offers f ON f.order_id = o.id AND f.status = 'ACCEPTED' WHERE o.rider_id IS DISTINCT FROM f.rider_id`,
            ),
            overCapacity: await h.sql(
                `SELECT r.id FROM riders r JOIN orders o ON o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP') GROUP BY r.id HAVING count(*) > r.capacity`,
            ),
            loadDrift:
                await h.sql(`SELECT r.id, r.active_load, count(f.id)::int AS actual FROM riders r
        LEFT JOIN offers f ON f.rider_id = r.id AND (f.status = 'PENDING' OR (f.status = 'ACCEPTED' AND EXISTS (SELECT 1 FROM orders o WHERE o.id = f.order_id AND o.status IN ('READY', 'PICKED_UP'))))
        GROUP BY r.id HAVING r.active_load <> count(f.id)`),
        }),
        stop: async () => {
            await Promise.all(apps.map((a) => a.close()));
            await pool.end();
            redis.disconnect();
        },
    };
    return h;
}
export type Harness = Awaited<ReturnType<typeof startHarness>>;
export const NO_VIOLATIONS = {
    ordersWithTwoRiders: [],
    wrongRider: [],
    overCapacity: [],
    loadDrift: [],
};

export async function until<T>(
    read: () => Promise<T | undefined | false | null>,
    what: string,
    timeoutMs = 10_000,
): Promise<T> {
    for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await sleep(50)) {
        const value = await read();
        if (value) return value;
    }
    throw new Error(`Timed out waiting for ${what}`);
}
