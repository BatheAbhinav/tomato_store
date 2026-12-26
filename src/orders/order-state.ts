import type { Actor } from '../auth/auth.decorators.js';
import { AppError, conflict, forbidden } from '../platform/errors.js';
import type { OrderRow, OrderStatus, Role } from '../platform/schema.js';

/** The whole state machine: from -> to -> roles that may make the move. Anything absent is illegal. */
export const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, readonly Role[]>>> = {
    PLACED: { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant', 'admin'] },
    ACCEPTED: { READY: ['restaurant'], CANCELLED: ['customer', 'restaurant', 'admin'] },
    READY: { PICKED_UP: ['rider'], CANCELLED: ['restaurant', 'admin'] },
    PICKED_UP: { DELIVERED: ['rider'] },
    DELIVERED: {},
    CANCELLED: {},
};

export const isTerminal = (status: OrderStatus) => status === 'DELIVERED' || status === 'CANCELLED';

export type TransitionOrder = Pick<
    OrderRow,
    'status' | 'customerId' | 'restaurantId' | 'riderId' | 'paymentStatus'
>;

export const isParticipant = (
    order: Pick<OrderRow, 'customerId' | 'restaurantId' | 'riderId'>,
    actor: Actor,
) =>
    actor.role === 'admin' ||
    (actor.role === 'customer' && order.customerId === actor.id) ||
    (actor.role === 'restaurant' && order.restaurantId === actor.id) ||
    (actor.role === 'rider' && order.riderId === actor.id);

/**
 * Call with the order row locked. Returns 'noop' when the order is already in the requested
 * status, so a retried request is harmless.
 */
export function checkTransition(
    order: TransitionOrder,
    to: OrderStatus,
    actor: Actor,
): 'apply' | 'noop' {
    if (!isParticipant(order, actor)) throw forbidden('You are not a participant in this order');
    if (order.status === to) return 'noop';

    const roles = TRANSITIONS[order.status][to];
    if (!roles) {
        throw conflict('ILLEGAL_TRANSITION', `An order cannot go from ${order.status} to ${to}`, {
            from: order.status,
            to,
            allowed: Object.keys(TRANSITIONS[order.status]),
        });
    }
    if (!roles.includes(actor.role)) {
        if (to === 'CANCELLED' && actor.role === 'customer') {
            throw conflict(
                'CANCELLATION_NOT_ALLOWED',
                `Customers cannot cancel an order that is ${order.status}`,
            );
        }
        throw forbidden(`Only ${roles.join(' or ')} can move an order to ${to}`);
    }
    if (to === 'ACCEPTED' && order.paymentStatus !== 'PAID') {
        throw new AppError(
            409,
            'PAYMENT_REQUIRED',
            'The order cannot be accepted until payment succeeds',
        );
    }
    return 'apply';
}
