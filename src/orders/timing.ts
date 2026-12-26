import { travelSeconds, type Point } from '../platform/geo.js';
import type { OrderRow } from '../platform/schema.js';

/** Time each stage may take before it counts as slow. Their sum is the delivery promise. */
export const ALLOWANCE_SECONDS = {
    payment: 120,
    accept: 180,
    assign: 60,
    pickup: 600,
    handoff: 120,
} as const;

const pickup = (o: Pick<OrderRow, 'pickupLat' | 'pickupLng'>): Point => ({
    lat: o.pickupLat,
    lng: o.pickupLng,
});
const dropoff = (o: Pick<OrderRow, 'dropoffLat' | 'dropoffLng'>): Point => ({
    lat: o.dropoffLat,
    lng: o.dropoffLng,
});

export type RouteFields = Pick<
    OrderRow,
    'pickupLat' | 'pickupLng' | 'dropoffLat' | 'dropoffLng' | 'prepMinutes'
>;

export const deliveryLegSeconds = (o: RouteFields, speedKmh: number) =>
    travelSeconds(pickup(o), dropoff(o), speedKmh);

export const promiseSeconds = (o: RouteFields, speedKmh: number) =>
    ALLOWANCE_SECONDS.payment +
    ALLOWANCE_SECONDS.accept +
    o.prepMinutes * 60 +
    ALLOWANCE_SECONDS.assign +
    ALLOWANCE_SECONDS.pickup +
    deliveryLegSeconds(o, speedKmh) +
    ALLOWANCE_SECONDS.handoff;

/**
 * Remaining prep, then rider to restaurant, then restaurant to customer. Without a known rider
 * position it uses the pickup allowance. Null once cancelled, 0 once delivered.
 */
export function etaSeconds(
    order: RouteFields & Pick<OrderRow, 'status' | 'acceptedAt'>,
    rider: Point | null,
    speedKmh: number,
    now = new Date(),
): number | null {
    const deliver = deliveryLegSeconds(order, speedKmh);
    const prep = order.prepMinutes * 60;
    switch (order.status) {
        case 'CANCELLED':
            return null;
        case 'DELIVERED':
            return 0;
        case 'PICKED_UP':
            return rider ? travelSeconds(rider, dropoff(order), speedKmh) : deliver;
        case 'READY':
            return (
                (rider ? travelSeconds(rider, pickup(order), speedKmh) : ALLOWANCE_SECONDS.pickup) +
                deliver
            );
        case 'ACCEPTED': {
            const cooked = order.acceptedAt
                ? (now.getTime() - order.acceptedAt.getTime()) / 1000
                : 0;
            return Math.round(Math.max(0, prep - cooked)) + ALLOWANCE_SECONDS.pickup + deliver;
        }
        case 'PLACED':
            return prep + ALLOWANCE_SECONDS.pickup + deliver;
    }
}
