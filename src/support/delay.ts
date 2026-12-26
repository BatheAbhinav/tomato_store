import { ALLOWANCE_SECONDS, deliveryLegSeconds, type RouteFields } from '../orders/timing.js';
import type { OrderRow } from '../platform/schema.js';

export const DELAY_REASONS = [
    'ON_TIME',
    'PAYMENT_PENDING',
    'RESTAURANT_SLOW',
    'NO_RIDER_AVAILABLE',
    'OFFERS_EXPIRED',
    'RIDER_OFFLINE',
    'RIDER_SLOW',
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

export type DelayInput = RouteFields &
    Pick<
        OrderRow,
        | 'placedAt'
        | 'paidAt'
        | 'acceptedAt'
        | 'readyAt'
        | 'assignedAt'
        | 'pickedUpAt'
        | 'deliveredAt'
        | 'cancelledAt'
        | 'promisedAt'
    >;

export interface DelayReport {
    is_late: boolean;
    /** The stage that ran furthest over its allowance, even if the order is still inside its promise. */
    reason: DelayReason;
    late_by_seconds: number;
    stages: {
        stage: string;
        reason: DelayReason;
        took_seconds: number;
        allowed_seconds: number;
        over_by_seconds: number;
    }[];
}

/**
 * Pure rules over recorded timestamps, with no model involved. The promise is the sum of the stage
 * allowances, so a late order always has at least one stage to blame.
 */
export function classifyDelay(
    o: DelayInput,
    context: { expiredOffers: number; riderOnline: boolean; speedKmh: number },
    now = new Date(),
): DelayReport {
    const end = o.deliveredAt ?? o.cancelledAt ?? now;
    const riderProblem: DelayReason =
        !o.deliveredAt && !o.cancelledAt && !context.riderOnline ? 'RIDER_OFFLINE' : 'RIDER_SLOW';

    const plan: {
        stage: string;
        reason: DelayReason;
        from: Date | null;
        to: Date | null;
        allowed: number;
    }[] = [
        {
            stage: 'payment',
            reason: 'PAYMENT_PENDING',
            from: o.placedAt,
            to: o.paidAt,
            allowed: ALLOWANCE_SECONDS.payment,
        },
        {
            stage: 'acceptance',
            reason: 'RESTAURANT_SLOW',
            from: o.paidAt,
            to: o.acceptedAt,
            allowed: ALLOWANCE_SECONDS.accept,
        },
        {
            stage: 'preparation',
            reason: 'RESTAURANT_SLOW',
            from: o.acceptedAt,
            to: o.readyAt,
            allowed: o.prepMinutes * 60,
        },
        {
            stage: 'rider_assignment',
            reason: context.expiredOffers > 0 ? 'OFFERS_EXPIRED' : 'NO_RIDER_AVAILABLE',
            from: o.readyAt,
            to: o.assignedAt,
            allowed: ALLOWANCE_SECONDS.assign,
        },
        {
            stage: 'pickup',
            reason: riderProblem,
            from: o.assignedAt,
            to: o.pickedUpAt,
            allowed: ALLOWANCE_SECONDS.pickup,
        },
        {
            stage: 'delivery',
            reason: riderProblem,
            from: o.pickedUpAt,
            to: o.deliveredAt,
            allowed: deliveryLegSeconds(o, context.speedKmh) + ALLOWANCE_SECONDS.handoff,
        },
    ];

    const stages = plan
        .filter((s) => s.from)
        .map((s) => {
            const took = Math.max(
                0,
                Math.round(((s.to ?? end).getTime() - s.from!.getTime()) / 1000),
            );
            return {
                stage: s.stage,
                reason: s.reason,
                took_seconds: took,
                allowed_seconds: s.allowed,
                over_by_seconds: Math.max(0, took - s.allowed),
            };
        });
    const worst = stages.reduce((a, b) => (b.over_by_seconds > a.over_by_seconds ? b : a));
    const lateBy = Math.max(0, Math.round((end.getTime() - o.promisedAt.getTime()) / 1000));
    return {
        is_late: lateBy > 0,
        reason: worst.over_by_seconds > 0 ? worst.reason : 'ON_TIME',
        late_by_seconds: lateBy,
        stages,
    };
}
