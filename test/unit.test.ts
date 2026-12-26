import { describe, expect, it } from 'vitest';
import { checkTransition, TRANSITIONS } from '../src/orders/order-state.js';
import { etaSeconds } from '../src/orders/timing.js';
import { signPayload, verifySignature } from '../src/payments/signature.js';
import { ORDER_STATUSES, type OrderStatus, type Role } from '../src/platform/schema.js';
import { contradicts, templateAnswer } from '../src/support/answer.js';
import { classifyDelay, type DelayInput } from '../src/support/delay.js';

describe('order state machine', () => {
    const order = (status: OrderStatus) => ({
        status,
        customerId: 'c',
        restaurantId: 's',
        riderId: 'r',
        paymentStatus: 'PAID' as const,
    });
    const who: Record<Role, string> = { customer: 'c', restaurant: 's', rider: 'r', admin: 'a' };

    it('allows exactly the listed moves, for every status pair and role', () => {
        for (const from of ORDER_STATUSES)
            for (const to of ORDER_STATUSES)
                for (const role of Object.keys(who) as Role[]) {
                    const attempt = () => checkTransition(order(from), to, { id: who[role], role });
                    if (from === to) expect(attempt()).toBe('noop');
                    else if (TRANSITIONS[from][to]?.includes(role)) expect(attempt()).toBe('apply');
                    else expect(attempt, `${role} ${from}->${to}`).toThrow();
                }
    });
    it('matches the brief', () => {
        expect(
            Object.fromEntries(ORDER_STATUSES.map((s) => [s, Object.keys(TRANSITIONS[s])])),
        ).toEqual({
            PLACED: ['ACCEPTED', 'CANCELLED'],
            ACCEPTED: ['READY', 'CANCELLED'],
            READY: ['PICKED_UP', 'CANCELLED'],
            PICKED_UP: ['DELIVERED'],
            DELIVERED: [],
            CANCELLED: [],
        });
    });
    it('rejects outsiders and unpaid acceptance', () => {
        expect(() =>
            checkTransition(order('PLACED'), 'ACCEPTED', { id: 'other', role: 'restaurant' }),
        ).toThrow(/participant/);
        expect(() =>
            checkTransition({ ...order('PLACED'), paymentStatus: 'UNPAID' }, 'ACCEPTED', {
                id: 's',
                role: 'restaurant',
            }),
        ).toThrow(/payment/);
    });
});

describe('webhook signature', () => {
    const body = Buffer.from('{"a":1}');
    const good = signPayload('k', 1000, body);
    const check = (header: string | undefined, now = 1000) =>
        verifySignature(header, body, 'k', 300, now);
    it('accepts only a fresh, correct signature', () => {
        expect(check(`t=1000,v1=${good}`)).toBe(true);
        expect(check(`t=1000,v1=${'0'.repeat(64)},v1=${good}`)).toBe(true);
        for (const bad of [
            undefined,
            '',
            'junk',
            `v1=${good}`,
            't=1000',
            `t=1001,v1=${good}`,
            `t=1000,v1=${good.slice(2)}`,
            `t=1000,v1=${'zz'.repeat(32)}`,
        ])
            expect(check(bad)).toBe(false);
        expect(check(`t=1000,v1=${good}`, 1301)).toBe(false);
        expect(check(`t=1000,v1=${good}`, 699)).toBe(false);
    });
});

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 12, minutes));
const base: DelayInput = {
    pickupLat: 12.97,
    pickupLng: 77.59,
    dropoffLat: 12.98,
    dropoffLng: 77.59,
    prepMinutes: 15,
    placedAt: at(0),
    paidAt: null,
    acceptedAt: null,
    readyAt: null,
    assignedAt: null,
    pickedUpAt: null,
    deliveredAt: null,
    cancelledAt: null,
    promisedAt: at(36),
};
const classify = (o: Partial<DelayInput>, now: number, expiredOffers = 0, riderOnline = true) =>
    classifyDelay({ ...base, ...o }, { expiredOffers, riderOnline, speedKmh: 22 }, at(now));

describe('delay classification', () => {
    const ready = { paidAt: at(1), acceptedAt: at(2), readyAt: at(12) };
    it('names the stage that overran most', () => {
        expect(classify({}, 1).reason).toBe('ON_TIME');
        expect(classify({}, 10).reason).toBe('PAYMENT_PENDING');
        expect(classify({ paidAt: at(1) }, 15).reason).toBe('RESTAURANT_SLOW');
        expect(classify({ paidAt: at(1), acceptedAt: at(2) }, 40)).toMatchObject({
            reason: 'RESTAURANT_SLOW',
            is_late: true,
            late_by_seconds: 240,
        });
        expect(classify(ready, 30).reason).toBe('NO_RIDER_AVAILABLE');
        expect(classify(ready, 30, 2).reason).toBe('OFFERS_EXPIRED');
        expect(classify({ ...ready, assignedAt: at(12) }, 40).reason).toBe('RIDER_SLOW');
        expect(classify({ ...ready, assignedAt: at(12) }, 40, 0, false).reason).toBe(
            'RIDER_OFFLINE',
        );
    });
    it('freezes the clock at delivery', () => {
        const done = { ...ready, assignedAt: at(12), pickedUpAt: at(15), deliveredAt: at(20) };
        expect(classify(done, 500)).toMatchObject({ is_late: false, reason: 'ON_TIME' });
    });
});

describe('eta', () => {
    it('falls as the rider approaches and is null or zero at the end', () => {
        const o = { ...base, status: 'PICKED_UP' as const };
        const far = etaSeconds(o, { lat: 12.97, lng: 77.59 }, 22)!;
        const near = etaSeconds(o, { lat: 12.979, lng: 77.59 }, 22)!;
        expect(near).toBeLessThan(far);
        expect(etaSeconds({ ...o, status: 'DELIVERED' }, null, 22)).toBe(0);
        expect(etaSeconds({ ...o, status: 'CANCELLED' }, null, 22)).toBeNull();
    });
});

describe('support answers', () => {
    it('spots invented statuses but not negated ones', () => {
        expect(contradicts('Your order has been delivered.', 'READY')).toBe(true);
        expect(contradicts('It is on its way to you!', 'ACCEPTED')).toBe(true);
        expect(contradicts('Your order was cancelled.', 'PICKED_UP')).toBe(true);
        expect(contradicts('Status: DELIVERED', 'READY')).toBe(true);
        expect(contradicts('It has not been delivered yet.', 'READY')).toBe(false);
        expect(contradicts('It has been picked up and is on its way to you.', 'PICKED_UP')).toBe(
            false,
        );
        expect(contradicts('It will be delivered in 10 minutes.', 'PICKED_UP')).toBe(false);
    });
    it('never contradicts itself in the template', () => {
        for (const status of ORDER_STATUSES) {
            const text = templateAnswer({
                order_id: 'x',
                status,
                payment_status: 'PAID',
                eta_seconds: 600,
                is_late: true,
                late_by_seconds: 300,
                delay_reason: 'RESTAURANT_SLOW',
            });
            expect(contradicts(text, status), text).toBe(false);
        }
    });
});
