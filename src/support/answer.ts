import type { OrderStatus } from '../platform/schema.js';
import type { DelayReason } from './delay.js';
import type { OrderFacts } from './support.tools.js';

const STATUS_TEXT: Record<OrderStatus, string> = {
    PLACED: 'has been placed and is waiting for the restaurant to accept it',
    ACCEPTED: 'has been accepted and is being prepared',
    READY: 'is ready at the restaurant and waiting to be picked up',
    PICKED_UP: 'has been picked up and is on its way to you',
    DELIVERED: 'has been delivered',
    CANCELLED: 'has been cancelled',
};

const REASON_TEXT: Record<DelayReason, string> = {
    ON_TIME: 'Every step so far has taken no longer than expected.',
    PAYMENT_PENDING: 'The main hold-up was waiting for payment to be confirmed.',
    RESTAURANT_SLOW: 'The main hold-up was the restaurant taking longer than expected.',
    NO_RIDER_AVAILABLE: 'The main hold-up was that no rider was free nearby.',
    OFFERS_EXPIRED: 'The main hold-up was that riders nearby did not take the delivery in time.',
    RIDER_OFFLINE: "The main hold-up is that we have lost contact with the rider's device.",
    RIDER_SLOW: 'The main hold-up was the rider taking longer than expected.',
};

const minutes = (seconds: number) => {
    const n = Math.max(1, Math.round(seconds / 60));
    return `${n} minute${n === 1 ? '' : 's'}`;
};

/** An answer built only from facts. Used without Gemini, and whenever its answer fails a check. */
export function templateAnswer(facts: OrderFacts | null): string {
    if (!facts) return 'I could not find any orders on your account.';
    const parts = [
        facts.status === 'PLACED' && facts.payment_status === 'UNPAID'
            ? 'Your order has been placed, but we have not received payment confirmation yet.'
            : `Your order ${STATUS_TEXT[facts.status]}.`,
    ];
    if (facts.eta_seconds)
        parts.push(`Estimated delivery is in about ${minutes(facts.eta_seconds)}.`);
    if (facts.is_late)
        parts.push(
            `It is running ${minutes(facts.late_by_seconds)} late. ${REASON_TEXT[facts.delay_reason]}`,
        );
    else if (facts.delay_reason !== 'ON_TIME') parts.push(REASON_TEXT[facts.delay_reason]);
    else if (facts.status !== 'CANCELLED') parts.push('It is not running late.');
    return parts.join(' ');
}

/** Phrases that assert a current status. Negated or future wording ("not yet delivered") does not match. */
const CLAIMS: [RegExp, OrderStatus][] = [
    [/\b(?:has|have|was|is|already)\s+(?:already\s+|now\s+|been\s+)*delivered\b/i, 'DELIVERED'],
    [/\b(?:has|have|was|is|already)\s+(?:already\s+|now\s+|been\s+)*cancell?ed\b/i, 'CANCELLED'],
    [/\b(?:has|have|already)\s+(?:already\s+|now\s+|been\s+)*picked up\b/i, 'PICKED_UP'],
    [
        /\b(?:is|now|currently)\s+(?:now\s+|currently\s+)*(?:out for delivery|on (?:its|the) way to you)\b/i,
        'PICKED_UP',
    ],
];
const HISTORY: Record<OrderStatus, OrderStatus[]> = {
    PLACED: ['PLACED'],
    ACCEPTED: ['PLACED', 'ACCEPTED'],
    READY: ['PLACED', 'ACCEPTED', 'READY'],
    PICKED_UP: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'],
    DELIVERED: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'],
    CANCELLED: ['PLACED', 'ACCEPTED', 'READY', 'CANCELLED'],
};

/** True when the prose claims something the order's real status rules out, or names another status outright. */
export function contradicts(answer: string, status: OrderStatus): boolean {
    if (
        CLAIMS.some(
            ([pattern, claimed]) => pattern.test(answer) && !HISTORY[status].includes(claimed),
        )
    )
        return true;
    const named = answer.match(/\b(PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED)\b/g) ?? [];
    return named.some((name) => !HISTORY[status].includes(name as OrderStatus));
}
