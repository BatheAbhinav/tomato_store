import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { AppConfig } from './config.js';

type Listener = (message: string) => void;

/** Commands and pub/sub. One subscriber connection is shared by every open tracking stream. */
@Injectable()
export class RedisService implements OnApplicationShutdown {
    private readonly logger = new Logger('Redis');
    readonly client: Redis;
    private readonly subscriber: Redis;
    private readonly listeners = new Map<string, Set<Listener>>();

    constructor(config: AppConfig) {
        // Short waits, so a request fails over within a few seconds during an outage, not half a minute.
        const retryStrategy = (attempt: number) => Math.min(attempt * 100, 500);
        this.client = new Redis(config.redisUrl, { maxRetriesPerRequest: 3, retryStrategy });
        this.subscriber = new Redis(config.redisUrl, { maxRetriesPerRequest: null, retryStrategy });
        const connections = { commands: this.client, 'pub/sub': this.subscriber };
        for (const [name, connection] of Object.entries(connections)) {
            connection.on('error', (error: Error) =>
                this.logger.error(`${name}: ${error.message}`),
            );
            connection.on('ready', () => this.logger.log(`${name} connection ready`));
            connection.on('reconnecting', (ms: number) =>
                this.logger.warn(`${name} connection lost; reconnecting in ${ms} ms`),
            );
        }
        this.subscriber.on('message', (channel: string, message: string) => {
            for (const listener of this.listeners.get(channel) ?? []) listener(message);
        });
    }

    async subscribe(channel: string, listener: Listener): Promise<() => void> {
        let set = this.listeners.get(channel);
        if (!set) this.listeners.set(channel, (set = new Set()));
        set.add(listener);
        // Always await SUBSCRIBE: it is idempotent, and a concurrent first subscriber may still be in flight.
        await this.subscriber.subscribe(channel);
        return () => {
            const current = this.listeners.get(channel);
            if (!current?.delete(listener) || current.size > 0) return;
            this.listeners.delete(channel);
            this.subscriber
                .unsubscribe(channel)
                .catch((error: Error) => this.logger.warn(error.message));
        };
    }

    /** Tells open tracking streams to re-read the order. Losing one is safe: streams also re-check on heartbeat. */
    async orderChanged(orderId: string) {
        try {
            await this.client.publish(orderChannel(orderId), 'changed');
        } catch (error) {
            this.logger.warn(
                `Could not publish change for order ${orderId}: ${(error as Error).message}`,
            );
        }
    }

    async onApplicationShutdown() {
        this.client.disconnect();
        this.subscriber.disconnect();
    }
}

export const orderChannel = (id: string) => `order:${id}`;
export const riderChannel = (id: string) => `rider:${id}`;
