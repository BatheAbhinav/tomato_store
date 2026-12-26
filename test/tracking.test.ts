import { afterAll, beforeAll, expect, it } from 'vitest';
import { north, startHarness, until, type Actor, type Harness } from './harness.js';

let h: Harness;
// Two instances: the ping may land on one while the stream is open on the other.
beforeAll(async () => void (h = await startHarness({ redisDb: 4, instances: 2 })));
afterAll(() => h.stop());

interface Event {
    type: string;
    data: any;
}
async function track(orderId: string, actor: Actor, viaQuery = false) {
    const abort = new AbortController();
    const res = await fetch(
        `${h.urls[0]}/api/orders/${orderId}/track${viaQuery ? `?token=${actor.token}` : ''}`,
        {
            headers: viaQuery ? {} : { authorization: `Bearer ${actor.token}` },
            signal: abort.signal,
        },
    );
    const events: Event[] = [];
    const done = (async () => {
        let buffer = '';
        for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
            buffer += chunk;
            for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
                const fields = Object.fromEntries(
                    buffer
                        .slice(0, end)
                        .split('\n')
                        .filter(Boolean)
                        .map((l) => [
                            l.slice(0, l.indexOf(':')),
                            l.slice(l.indexOf(':') + 1).trim(),
                        ]),
                );
                buffer = buffer.slice(end + 2);
                if (fields.data)
                    events.push({ type: fields.event!, data: JSON.parse(fields.data) });
            }
        }
    })().catch(() => undefined);
    return {
        res,
        events,
        done,
        close: () => abort.abort(),
        wait: (type: string, test: (d: any) => boolean = () => true) =>
            until(async () => events.find((e) => e.type === type && test(e.data)), `${type} event`),
    };
}

it('streams status, movement and a shrinking ETA until delivery', async () => {
    const {
        riders: [r],
        restaurants: [s],
        customers: [c],
    } = await h.actors(1);
    const order = await h.accepted(c!, s!);
    const live = await track(order.id, c!);
    expect(live.res.headers.get('content-type')).toContain('text/event-stream');
    await live.wait(
        'snapshot',
        (d) => d.status === 'ACCEPTED' && d.rider === null && d.eta_seconds > 0,
    );

    await h.ping(r!, north(-1500));
    await h.status(order.id, s!, 'READY');
    await live.wait('status', (d) => d.status === 'READY');
    const [offer] = await until(
        async () => (await h.offers(r!)).length > 0 && h.offers(r!),
        'an offer',
    );
    await h.accept(r!, offer!.offer_id);
    await live.wait('status', (d) => d.rider?.id === r!.id && d.rider.location !== null);

    for (const m of [-1000, -500, 0]) await h.ping(r!, north(m));
    await until(
        async () => live.events.filter((e) => e.type === 'location').length >= 3,
        'three locations',
    );
    await h.status(order.id, r!, 'PICKED_UP');
    await live.wait('status', (d) => d.status === 'PICKED_UP');
    for (const m of [500, 1000, 1400]) await h.ping(r!, north(m));
    await until(
        async () => live.events.filter((e) => e.type === 'location').length >= 6,
        'six locations',
    );

    const etas = live.events.filter((e) => e.type === 'location').map((e) => e.data.eta_seconds);
    expect(etas).toEqual([...etas].sort((a, b) => b - a));
    expect(etas.at(-1)).toBeLessThan(etas[0] / 5);

    await h.status(order.id, r!, 'DELIVERED');
    await live.wait('end', (d) => d.status === 'DELIVERED' && d.eta_seconds === 0);
    await live.done;
});

it('refuses other customers with a JSON error, and takes a query token only here', async () => {
    const {
        restaurants: [s],
        customers: [c, other],
    } = await h.actors(0, 1, 2);
    const { body: order } = await h.place(c!, s!);
    const denied = await h.call('GET', `/api/orders/${order.id}/track`, other!);
    expect([denied.status, denied.body.error.code]).toEqual([403, 'FORBIDDEN']);
    expect((await h.call('GET', `/api/orders/${order.id}/track`)).status).toBe(401);
    expect((await h.call('GET', `/api/orders/${order.id}?token=${c!.token}`)).status).toBe(401);
    const live = await track(order.id, c!, true);
    await live.wait('snapshot');
    live.close();
    await live.done;
    await until(
        async () => ((await h.redis.pubsub('NUMSUB', `order:${order.id}`)) as unknown[])[1] === 0,
        'the subscription to close',
    );
});
