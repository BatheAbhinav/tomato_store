import { Injectable } from '@nestjs/common';
import type { Actor } from '../auth/auth.decorators.js';
import { isTerminal } from '../orders/order-state.js';
import { OrdersService } from '../orders/orders.service.js';
import type { OrderRow, OrderStatus } from '../platform/schema.js';
import { LocationsService } from '../riders/locations.service.js';
import type { DelayReason, DelayReport } from './delay.js';
import { DelayService } from './delay.service.js';

/** What we know about an order. Every field comes from the database or Redis. */
export interface OrderFacts {
    order_id: string;
    status: OrderStatus;
    payment_status: string;
    eta_seconds: number | null;
    is_late: boolean;
    late_by_seconds: number;
    delay_reason: DelayReason;
}

/**
 * The read-only tools. Each instance call takes the authenticated actor from the server, never from
 * the model, so no prompt can reach another customer's order.
 */
@Injectable()
export class SupportTools {
    constructor(
        private readonly orders: OrdersService,
        private readonly delays: DelayService,
        private readonly locations: LocationsService,
    ) {}

    async listMyOrders(actor: Actor) {
        const rows = await this.orders.listFor(actor, 10);
        return rows.map((o) => ({
            order_id: o.id,
            status: o.status,
            total: o.total,
            items: o.items.map((i) => `${i.quantity} x ${i.name}`),
            placed_at: o.placedAt,
        }));
    }

    async getOrder(actor: Actor, orderId: string) {
        const { note: _note, ...order } = await this.orders.present(
            await this.orders.findVisible(actor, orderId),
        );
        return order;
    }

    async getTracking(actor: Actor, orderId: string) {
        const order = await this.orders.findVisible(actor, orderId);
        const { eta_seconds } = await this.orders.present(order);
        const tracked = order.riderId && !isTerminal(order.status) ? order.riderId : null;
        const [location, online] = await Promise.all([
            tracked ? this.locations.last(tracked) : null,
            tracked ? this.locations.online([tracked]) : new Set<string>(),
        ]);
        return {
            order_id: order.id,
            status: order.status,
            eta_seconds,
            rider_assigned: order.riderId !== null,
            rider_online: tracked ? online.has(tracked) : null,
            rider_location: location,
        };
    }

    async getDelayReport(
        actor: Actor,
        orderId: string,
    ): Promise<DelayReport & { order_id: string; status: OrderStatus }> {
        const order = await this.orders.findVisible(actor, orderId);
        return { order_id: order.id, status: order.status, ...(await this.delays.report(order)) };
    }

    async facts(actor: Actor, orderId: string): Promise<OrderFacts> {
        const order: OrderRow = await this.orders.findVisible(actor, orderId);
        const [{ eta_seconds }, delay] = await Promise.all([
            this.orders.present(order),
            this.delays.report(order),
        ]);
        return {
            order_id: order.id,
            status: order.status,
            payment_status: order.paymentStatus,
            eta_seconds,
            is_late: delay.is_late,
            late_by_seconds: delay.late_by_seconds,
            delay_reason: delay.reason,
        };
    }

    /** The order a question is most likely about: the newest still in progress, else the newest. */
    async likelyOrderId(actor: Actor): Promise<string | null> {
        const rows = await this.orders.listFor(actor, 20);
        return (rows.find((o) => !isTerminal(o.status)) ?? rows[0])?.id ?? null;
    }
}
