import { Injectable, Logger, type MessageEvent } from '@nestjs/common';
import { Observable } from 'rxjs';
import type { Actor } from '../auth/auth.decorators.js';
import { isTerminal } from '../orders/order-state.js';
import { OrdersService } from '../orders/orders.service.js';
import { etaSeconds } from '../orders/timing.js';
import { AppConfig } from '../platform/config.js';
import { orderChannel, RedisService, riderChannel } from '../platform/redis.js';
import type { OrderRow } from '../platform/schema.js';
import { LocationsService, type RiderLocation } from '../riders/locations.service.js';

const HEARTBEAT_MS = 15_000;

@Injectable()
export class TrackingService {
    private readonly logger = new Logger('Tracking');

    constructor(
        private readonly orders: OrdersService,
        private readonly redis: RedisService,
        private readonly locations: LocationsService,
        private readonly config: AppConfig,
    ) {}

    /** Checks access before the stream opens, so a refusal is a normal JSON error. */
    async open(actor: Actor, orderId: string): Promise<Observable<MessageEvent>> {
        await this.orders.findVisible(actor, orderId);
        return this.stream(orderId, `${actor.role}:${actor.id}`);
    }

    /**
     * snapshot, then `status` on every change, `location` on every ping, a `heartbeat` every 15 s, and `end`.
     * Subscribing before the first read means no change can fall between the two.
     */
    private stream(orderId: string, viewer: string): Observable<MessageEvent> {
        return new Observable<MessageEvent>((subscriber) => {
            const openedAt = Date.now();
            let sent = 0;
            this.logger.log(`Stream opened: order=${orderId} viewer=${viewer}`);
            let order: OrderRow | undefined;
            let location: RiderLocation | null = null;
            let riderId: string | null = null;
            let leaveRider: (() => void) | undefined;
            let leaveOrder: (() => void) | undefined;
            let tail: Promise<void> = Promise.resolve();

            const leaveAll = () => {
                leaveRider?.();
                leaveOrder?.();
                leaveRider = leaveOrder = undefined;
            };
            // One step at a time, so events always reach the client in order.
            const enqueue = (step: () => Promise<void> | void) => {
                tail = tail.then(async () => {
                    if (subscriber.closed) return;
                    try {
                        await step();
                    } catch (error) {
                        this.logger.warn(
                            `Tracking step for order ${orderId} failed: ${(error as Error).message}`,
                        );
                    }
                    // The client may have left while a subscription was being set up.
                    if (subscriber.closed) leaveAll();
                });
            };

            const emit = (type: string) => {
                sent++;
                if (type !== 'location')
                    this.logger.debug(
                        `Stream event ${type}: order=${orderId} status=${order!.status}`,
                    );
                subscriber.next({ type, data: this.view(order!, location) });
            };

            const refresh = async (first: boolean) => {
                const next = await this.orders.find(orderId);
                const changed =
                    !order ||
                    next.status !== order.status ||
                    next.riderId !== order.riderId ||
                    next.paymentStatus !== order.paymentStatus;
                order = next;

                const wanted = isTerminal(next.status) ? null : next.riderId;
                if (wanted !== riderId) {
                    leaveRider?.();
                    leaveRider = undefined;
                    riderId = wanted;
                    location = null;
                    if (wanted) {
                        leaveRider = await this.redis.subscribe(riderChannel(wanted), (message) =>
                            enqueue(() => {
                                if (riderId !== wanted) return;
                                location = JSON.parse(message) as RiderLocation;
                                emit('location');
                            }),
                        );
                        location = await this.locations.last(wanted);
                    }
                }

                if (first) emit('snapshot');
                else if (changed) emit('status');
                if (isTerminal(next.status)) {
                    emit('end');
                    subscriber.complete();
                }
            };

            enqueue(async () => {
                leaveOrder = await this.redis.subscribe(orderChannel(orderId), () =>
                    enqueue(() => refresh(!order)),
                );
                await refresh(true);
            });
            // Re-reading here also repairs a missed pub/sub message.
            const heartbeat = setInterval(() => {
                enqueue(async () => {
                    await refresh(!order);
                    if (!subscriber.closed)
                        subscriber.next({
                            type: 'heartbeat',
                            data: { at: new Date().toISOString() },
                        });
                });
            }, HEARTBEAT_MS);

            return () => {
                clearInterval(heartbeat);
                leaveAll();
                this.logger.log(
                    `Stream closed: order=${orderId} viewer=${viewer} after ${Math.round((Date.now() - openedAt) / 1000)} s, ${sent} events`,
                );
            };
        });
    }

    private view(order: OrderRow, location: RiderLocation | null) {
        const eta = etaSeconds(order, location, this.config.riderSpeedKmh);
        return {
            order_id: order.id,
            status: order.status,
            payment_status: order.paymentStatus,
            rider: order.riderId
                ? {
                      id: order.riderId,
                      location: location && {
                          lat: location.lat,
                          lng: location.lng,
                          updated_at: location.at,
                      },
                  }
                : null,
            eta_seconds: eta,
            eta_at: eta === null ? null : new Date(Date.now() + eta * 1000).toISOString(),
        };
    }
}
