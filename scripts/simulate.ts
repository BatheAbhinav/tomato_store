/**
 * Drives a running deployment through the public API only: 200 orders and 100 moving riders by default.
 *
 *   BASE_URL=http://localhost:3000 WEBHOOK_SECRET=whsec_aiopen_r2_test pnpm simulate
 *
 * Needs EVAL_ENABLED=true on the target. Exits 1 if an order gets two riders, a rider exceeds
 * capacity, any order is left undelivered, or a request fails unexpectedly.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
    options: {
        orders: { type: 'string', default: '200' },
        riders: { type: 'string', default: '100' },
        'ignore-rate': { type: 'string', default: '0.05' }, // share of offers a rider lets lapse
        'arrival-seconds': { type: 'string', default: '10' }, // orders are placed over this long
        'ping-seconds': { type: 'string', default: '5' },
        'speed-mps': { type: 'string', default: '250' }, // sped up, so a run takes about a minute
        'timeout-seconds': { type: 'string', default: '150' },
    },
});
const opt = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Number(v)])) as Record<
    string,
    number
>;
const ORDERS = opt.orders!,
    RIDERS = opt.riders!,
    PING_MS = opt['ping-seconds']! * 1000;
const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
// A fresh area each run: riders from a previous run count as online for 60 s and would be offered orders.
const CENTRE = { lat: 8 + Math.random() * 20, lng: 74 + Math.random() * 8 };

interface Point {
    lat: number;
    lng: number;
}
interface Actor {
    id: string;
    token: string;
}
interface Order {
    id: string;
    status: string;
    total: number;
    rider_id: string | null;
    ready_at: string;
}
interface Offer {
    offer_id: string;
    order_id: string;
    created_at: string;
    pickup: Point;
    dropoff: Point;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const metres = (a: Point, b: Point) =>
    Math.hypot(
        (a.lat - b.lat) * 111_195,
        (a.lng - b.lng) * 111_195 * Math.cos((a.lat * Math.PI) / 180),
    );
const problems: string[] = [];
let requests = 0;
let done = false;

async function api<T>(
    method: string,
    path: string,
    actor?: Actor,
    body?: unknown,
    headers: Record<string, string> = {},
    allow: number[] = [],
): Promise<T | null> {
    requests += 1;
    const res = await fetch(BASE + path, {
        method,
        headers: {
            'content-type': 'application/json',
            ...(actor && { authorization: `Bearer ${actor.token}` }),
            ...headers,
        },
        body:
            body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    if (allow.includes(res.status)) return null;
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
    return JSON.parse(text) as T;
}

const readyAt = new Map<string, number>();
const firstOfferAt = new Map<string, number>();
const assignedTo = new Map<string, string>();
const delivered = new Set<string>();
const lapsedOrders = new Set<string>();

class SimRider {
    private at: Point = {
        lat: CENTRE.lat + (Math.random() - 0.5) * 0.05,
        lng: CENTRE.lng + (Math.random() - 0.5) * 0.05,
    };
    private readonly jobs: Offer[] = [];
    private readonly ignored = new Set<string>();
    constructor(private readonly actor: Actor & { capacity: number }) {}

    async pings() {
        await sleep(Math.random() * Math.min(PING_MS, 1000));
        for (; !done; await sleep(PING_MS)) await this.ping();
    }
    private ping = () => api('POST', `/api/riders/${this.actor.id}/location`, this.actor, this.at);

    async takeOffers() {
        for (await sleep(Math.random() * 1000); !done; await sleep(1000)) {
            const { offers } = (await api<{ offers: Offer[] }>(
                'GET',
                `/api/riders/${this.actor.id}/offers`,
                this.actor,
            ))!;
            for (const offer of offers) {
                const at = Date.parse(offer.created_at);
                firstOfferAt.set(
                    offer.order_id,
                    Math.min(at, firstOfferAt.get(offer.order_id) ?? Infinity),
                );
                if (this.ignored.has(offer.offer_id)) continue;
                // At most once per order, which bounds the length of a run.
                if (!lapsedOrders.has(offer.order_id) && Math.random() < opt['ignore-rate']!) {
                    lapsedOrders.add(offer.order_id);
                    this.ignored.add(offer.offer_id);
                    continue;
                }
                if (
                    !(await api(
                        'POST',
                        `/api/riders/${this.actor.id}/offers/${offer.offer_id}/accept`,
                        this.actor,
                        undefined,
                        {},
                        [409],
                    ))
                )
                    continue;
                const previous = assignedTo.get(offer.order_id);
                if (previous && previous !== this.actor.id)
                    problems.push(`order ${offer.order_id} accepted by two riders`);
                assignedTo.set(offer.order_id, this.actor.id);
                this.jobs.push(offer);
                if (this.jobs.length > this.actor.capacity)
                    problems.push(`rider ${this.actor.id} holds ${this.jobs.length} orders`);
            }
        }
    }

    async deliver() {
        for (; !done; await sleep(200)) {
            const job = this.jobs[0];
            if (!job) continue;
            await this.moveTo(job.pickup);
            await this.step(job, 'PICKED_UP');
            await this.moveTo(job.dropoff);
            // Leave the local list first: the server frees the slot before its reply arrives.
            this.jobs.shift();
            await this.step(job, 'DELIVERED');
            delivered.add(job.order_id);
        }
    }
    private step = (job: Offer, status: string) =>
        api('POST', `/api/orders/${job.order_id}/status`, this.actor, { status });
    private async moveTo(target: Point) {
        for (
            let left = metres(this.at, target);
            left > 1 && !done;
            left = metres(this.at, target)
        ) {
            await sleep(250);
            const f = Math.min(1, (opt['speed-mps']! * 0.25) / left);
            this.at = {
                lat: this.at.lat + (target.lat - this.at.lat) * f,
                lng: this.at.lng + (target.lng - this.at.lng) * f,
            };
        }
    }
}

async function placeOrder(customer: Actor, restaurant: Actor, itemId: string): Promise<string> {
    const order = (await api<Order>(
        'POST',
        '/api/orders',
        customer,
        {
            restaurant_id: restaurant.id,
            items: [{ menu_item_id: itemId, quantity: 1 + Math.floor(Math.random() * 3) }],
            dropoff: {
                lat: CENTRE.lat + (Math.random() - 0.5) * 0.04,
                lng: CENTRE.lng + (Math.random() - 0.5) * 0.04,
            },
        },
        { 'idempotency-key': randomUUID() },
    ))!;
    const raw = JSON.stringify({
        id: `evt_${randomUUID()}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
    });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
    await api('POST', '/api/payments/webhook', undefined, raw, {
        'x-signature': `t=${t},v1=${v1}`,
    });
    await api('POST', `/api/orders/${order.id}/status`, restaurant, { status: 'ACCEPTED' });
    await sleep(Math.random() * 2000);
    const ready = (await api<Order>('POST', `/api/orders/${order.id}/status`, restaurant, {
        status: 'READY',
    }))!;
    readyAt.set(order.id, Date.parse(ready.ready_at));
    return order.id;
}

/** Follows one order over SSE and counts what the customer would see. */
async function follow(
    orderId: string,
    customer: Actor,
    seen: { locations: number; ended: number },
) {
    const res = await fetch(`${BASE}/api/orders/${orderId}/track`, {
        headers: { authorization: `Bearer ${customer.token}` },
    });
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
        seen.locations += chunk.match(/^event: location$/gm)?.length ?? 0;
        seen.ended += chunk.match(/^event: end$/gm)?.length ?? 0;
    }
}

const started = Date.now();
// The endpoint caps each kind at 500 per call.
const riders: (Actor & { capacity: number })[] = [];
for (let left = RIDERS; left > 0; left -= 500) {
    riders.push(
        ...(await api<{ riders: typeof riders }>('POST', '/api/eval/actors', undefined, {
            riders: Math.min(500, left),
            restaurants: 0,
            customers: 0,
            near: CENTRE,
            rider_capacity: 2,
        }))!.riders,
    );
}
const { restaurants, customers } = (await api<{ restaurants: Actor[]; customers: Actor[] }>(
    'POST',
    '/api/eval/actors',
    undefined,
    { riders: 0, restaurants: 10, customers: 50, near: CENTRE },
))!;
const menus = await Promise.all(
    restaurants.map(
        async (r) =>
            (await api<{ items: { id: string }[] }>(
                'GET',
                `/api/restaurants/${r.id}/menu`,
                customers[0],
            ))!.items[0]!.id,
    ),
);

const fail = (error: Error) => void problems.push(error.message);
const loops = riders.flatMap((r) => {
    const rider = new SimRider(r);
    return [rider.pings().catch(fail), rider.takeOffers().catch(fail), rider.deliver().catch(fail)];
});
await sleep(1500);

const seen = { locations: 0, ended: 0 };
const streams: Promise<void>[] = [];
const placed = await Promise.all(
    Array.from({ length: ORDERS }, async (_, i) => {
        await sleep((i / ORDERS) * opt['arrival-seconds']! * 1000);
        const customer = customers[i % customers.length]!;
        const id = await placeOrder(
            customer,
            restaurants[i % restaurants.length]!,
            menus[i % menus.length]!,
        ).catch((e: Error) => fail(e));
        if (id && i % 20 === 0) streams.push(follow(id, customer, seen).catch(fail));
        return id ? { id, customer } : null;
    }),
);

const orders = placed.filter((p) => p !== null);
const deadline = started + opt['timeout-seconds']! * 1000;
while (delivered.size < orders.length && Date.now() < deadline) await sleep(250);
if (delivered.size === orders.length) await Promise.race([Promise.all(streams), sleep(3000)]);
done = true;
await Promise.all(loops);

for (const { id, customer } of orders) {
    const o = (await api<Order>('GET', `/api/orders/${id}`, customer))!;
    if (o.status !== 'DELIVERED') problems.push(`order ${id} ended as ${o.status}`);
    if (o.rider_id !== (assignedTo.get(id) ?? null))
        problems.push(`order ${id} has rider ${o.rider_id}, expected ${assignedTo.get(id)}`);
}
if (seen.ended !== streams.length)
    problems.push(`${streams.length - seen.ended} tracking streams did not end`);

const waits = orders
    .flatMap(({ id }) => (firstOfferAt.has(id) ? [firstOfferAt.get(id)! - readyAt.get(id)!] : []))
    .sort((a, b) => a - b);
const pct = (p: number) => `${waits[Math.min(waits.length - 1, Math.floor(waits.length * p))]} ms`;
console.log(
    `Orders delivered     ${delivered.size} / ${ORDERS} by ${RIDERS} riders in ${Math.round((Date.now() - started) / 1000)} s`,
);
console.log(`READY to first offer p50 ${pct(0.5)}, p95 ${pct(0.95)}, max ${pct(1)}`);
console.log(`Offers left to lapse ${lapsedOrders.size}`);
console.log(`Tracking             ${streams.length} streams, ${seen.locations} location events`);
console.log(`API requests         ${requests}`);
console.log(`Violations/problems  ${problems.length}`);
for (const p of problems.slice(0, 20)) console.log(`  - ${p}`);
process.exit(problems.length ? 1 : 0);
