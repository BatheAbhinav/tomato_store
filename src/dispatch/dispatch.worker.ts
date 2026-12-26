import {
    Injectable,
    Logger,
    type BeforeApplicationShutdown,
    type OnApplicationBootstrap,
} from '@nestjs/common';
import { AppConfig } from '../platform/config.js';
import {
    DISPATCH_QUEUE,
    OFFER_EXPIRY_QUEUE,
    QueueService,
    type DispatchJob,
    type OfferExpiryJob,
} from '../platform/queue.js';
import { DispatchService } from './dispatch.service.js';

/** Runs only where ROLE is worker or all. HTTP requests never dispatch. */
@Injectable()
export class DispatchWorker implements OnApplicationBootstrap, BeforeApplicationShutdown {
    private readonly logger = new Logger('DispatchWorker');
    private timer?: NodeJS.Timeout;
    private sweeping: Promise<void> = Promise.resolve();
    private stopped = false;

    constructor(
        private readonly config: AppConfig,
        private readonly queue: QueueService,
        private readonly dispatch: DispatchService,
    ) {}

    async onApplicationBootstrap() {
        if (!this.config.runsWorker) return;
        await this.queue.work<DispatchJob>(DISPATCH_QUEUE, async ({ orderId }) => {
            const result = await this.dispatch.dispatch(orderId);
            this.logger.debug(`Dispatch job for order ${orderId}: ${result}`);
        });
        await this.queue.work<OfferExpiryJob>(OFFER_EXPIRY_QUEUE, async ({ offerId }) => {
            await this.dispatch.expire(offerId);
        });
        this.scheduleSweep();
        this.logger.log(
            `Dispatch worker started: concurrency=${this.config.dispatchConcurrency} sweep_every=${this.config.sweepIntervalMs} ms ` +
                `offer_ttl=${this.config.offerTtlSeconds} s radius=${this.config.dispatchRadiusM} m`,
        );
    }

    private scheduleSweep() {
        if (this.stopped) return;
        this.timer = setTimeout(() => {
            this.sweeping = this.dispatch
                .sweep()
                .catch((error: Error) => this.logger.error(`Sweep failed: ${error.stack}`))
                .finally(() => this.scheduleSweep());
        }, this.config.sweepIntervalMs);
    }

    async beforeApplicationShutdown() {
        if (!this.config.runsWorker) return;
        this.stopped = true;
        clearTimeout(this.timer);
        await this.sweeping;
        this.logger.log('Dispatch worker stopped');
    }
}
