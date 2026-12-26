import { Injectable } from '@nestjs/common';
import { and, count, eq, getTableColumns, gt, gte, inArray } from 'drizzle-orm';
import { AppConfig } from '../platform/config.js';
import { Database } from '../platform/db.js';
import { offers, orders, type OrderRow } from '../platform/schema.js';
import { LocationsService } from '../riders/locations.service.js';
import { classifyDelay, DELAY_REASONS, type DelayReason, type DelayReport } from './delay.js';

const PAGE = 2000;

type DelayRow = Omit<OrderRow, 'items' | 'note'>;

@Injectable()
export class DelayService {
    constructor(
        private readonly database: Database,
        private readonly locations: LocationsService,
        private readonly config: AppConfig,
    ) {}

    async report(order: DelayRow): Promise<DelayReport> {
        return (await this.reports([order])).get(order.id)!;
    }

    private async reports(rows: DelayRow[]): Promise<Map<string, DelayReport>> {
        const now = new Date();
        const riderIds = [
            ...new Set(
                rows.flatMap((o) =>
                    o.riderId && !o.deliveredAt && !o.cancelledAt ? [o.riderId] : [],
                ),
            ),
        ];
        const [expired, online] = await Promise.all([
            this.expiredOffers(rows.map((o) => o.id)),
            this.locations.online(riderIds),
        ]);
        return new Map(
            rows.map((o) => [
                o.id,
                classifyDelay(
                    o,
                    {
                        expiredOffers: expired.get(o.id) ?? 0,
                        riderOnline: o.riderId !== null && online.has(o.riderId),
                        speedKmh: this.config.riderSpeedKmh,
                    },
                    now,
                ),
            ]),
        );
    }

    private async expiredOffers(ids: string[]) {
        if (ids.length === 0) return new Map<string, number>();
        const rows = await this.database.db
            .select({ orderId: offers.orderId, n: count() })
            .from(offers)
            .where(and(inArray(offers.orderId, ids), eq(offers.status, 'EXPIRED')))
            .groupBy(offers.orderId);
        return new Map(rows.map((r) => [r.orderId, r.n]));
    }

    /** Reads the window in pages, so a full day at 50,000 orders is counted completely. */
    async summary(hours: number) {
        const since = new Date(Date.now() - hours * 3_600_000);
        const { items: _items, note: _note, ...columns } = getTableColumns(orders);
        const byReason = Object.fromEntries(DELAY_REASONS.map((r) => [r, 0])) as Record<
            DelayReason,
            number
        >;
        const worst: {
            order_id: string;
            status: string;
            reason: DelayReason;
            late_by_seconds: number;
        }[] = [];
        let total = 0;
        let late = 0;

        for (let after: string | undefined; ;) {
            const page: DelayRow[] = await this.database.db
                .select(columns)
                .from(orders)
                .where(and(gte(orders.placedAt, since), after ? gt(orders.id, after) : undefined))
                .orderBy(orders.id)
                .limit(PAGE);
            const reports = await this.reports(page);
            for (const o of page) {
                const r = reports.get(o.id)!;
                total += 1;
                byReason[r.reason] += 1;
                if (!r.is_late) continue;
                late += 1;
                worst.push({
                    order_id: o.id,
                    status: o.status,
                    reason: r.reason,
                    late_by_seconds: r.late_by_seconds,
                });
            }
            worst.sort((a, b) => b.late_by_seconds - a.late_by_seconds).splice(50);
            if (page.length < PAGE) break;
            after = page.at(-1)!.id;
        }
        return {
            window_hours: hours,
            total_orders: total,
            late_orders: late,
            by_reason: byReason,
            worst_orders: worst,
        };
    }
}
