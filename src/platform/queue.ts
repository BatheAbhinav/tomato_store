import {
    Injectable,
    Logger,
    type BeforeApplicationShutdown,
    type OnModuleInit,
} from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { fromDrizzle, PgBoss } from 'pg-boss';
import { AppConfig } from './config.js';
import type { Tx } from './db.js';

export const DISPATCH_QUEUE = 'dispatch-order';
export const OFFER_EXPIRY_QUEUE = 'offer-expiry';

export interface DispatchJob {
    orderId: string;
}
export interface OfferExpiryJob {
    offerId: string;
}

/** Jobs live in Postgres, so they commit or roll back together with the order change that caused them. */
@Injectable()
export class QueueService implements OnModuleInit, BeforeApplicationShutdown {
    private readonly logger = new Logger('Queue');
    readonly boss: PgBoss;

    constructor(private readonly config: AppConfig) {
        this.boss = new PgBoss({
            connectionString: config.databaseUrl,
            max: 6,
            useListenNotify: true,
            supervise: config.runsWorker,
            schedule: false,
        });
        this.boss.on('error', (error: Error) => this.logger.error(error.message));
    }

    async onModuleInit() {
        await this.boss.start();
        const options = {
            retryLimit: 5,
            retryDelay: 1,
            retryBackoff: true,
            expireInSeconds: 60,
            deleteAfterSeconds: 3600,
        };
        await this.boss.createQueue(DISPATCH_QUEUE, { ...options, notify: true });
        await this.boss.createQueue(OFFER_EXPIRY_QUEUE, options);
        this.logger.log(
            `Job queue ready: ${this.config.runsWorker ? 'this process runs jobs' : 'this process only adds jobs'}`,
        );
    }

    async enqueueDispatch(tx: Tx, orderId: string) {
        await this.boss.send(DISPATCH_QUEUE, { orderId } satisfies DispatchJob, {
            db: fromDrizzle(tx, sql),
        });
        this.logger.verbose(`Queued dispatch for order ${orderId}, pending commit`);
    }

    async enqueueOfferExpiry(tx: Tx, offerId: string, expiresAt: Date) {
        await this.boss.send(OFFER_EXPIRY_QUEUE, { offerId } satisfies OfferExpiryJob, {
            db: fromDrizzle(tx, sql),
            startAfter: expiresAt,
        });
        this.logger.verbose(
            `Queued expiry of offer ${offerId} for ${expiresAt.toISOString()}, pending commit`,
        );
    }

    async work<T extends object>(queue: string, handler: (data: T) => Promise<void>) {
        await this.boss.work<T>(
            queue,
            {
                localConcurrency: this.config.dispatchConcurrency,
                pollingIntervalSeconds: 0.5,
                notifyPollingIntervalSeconds: 2,
            },
            async (jobs) => {
                for (const job of jobs) {
                    try {
                        await handler(job.data);
                    } catch (error) {
                        // pg-boss retries it; the sweep is the last resort after that.
                        this.logger.error(
                            `Job ${job.id} on ${queue} failed and will be retried: ${(error as Error).stack}`,
                        );
                        throw error;
                    }
                }
            },
        );
    }

    async beforeApplicationShutdown() {
        await this.boss.stop({ graceful: true, timeout: 5000 });
        this.logger.log('Job queue stopped');
    }
}
