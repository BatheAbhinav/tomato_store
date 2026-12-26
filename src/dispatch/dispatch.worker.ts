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
        await this.queue.work<DispatchJob>(
            DISPATCH_QUEUE,
            async ({ orderId }) => void (await this.dispatch.dispatch(orderId)),
        );
        await this.queue.work<OfferExpiryJob>(
            OFFER_EXPIRY_QUEUE,
            async ({ offerId }) => void (await this.dispatch.expire(offerId)),
        );
        this.scheduleSweep();
        this.logger.log('Dispatch worker started');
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
        this.stopped = true;
        clearTimeout(this.timer);
        await this.sweeping;
    }
}
