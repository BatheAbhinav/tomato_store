import {
    Body,
    Controller,
    HttpCode,
    Injectable,
    Logger,
    Post,
    UseGuards,
    type CanActivate,
    type ExecutionContext,
    type RawBodyRequest,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
    IsDefined,
    IsInt,
    IsNotEmpty,
    IsString,
    IsUUID,
    Max,
    MaxLength,
    Min,
    ValidateIf,
    ValidateNested,
} from 'class-validator';
import { eq, sql } from 'drizzle-orm';
import type { Request } from 'express';
import { Public } from '../auth/auth.decorators.js';
import { lockOrder } from '../dispatch/offer-ledger.js';
import { AppConfig } from '../platform/config.js';
import { Database } from '../platform/db.js';
import { AppError, notFound, unprocessable } from '../platform/errors.js';
import { RedisService } from '../platform/redis.js';
import { orderEvents, orders, paymentEvents } from '../platform/schema.js';
import { verifySignature } from './signature.js';
import { RateLimit } from '../platform/rate-limit.js';

const PAYMENT_SUCCEEDED = 'payment.succeeded';

class PaymentDataDto {
    @ApiProperty({ format: 'uuid' }) @IsUUID() order_id: string;
    @ApiProperty({ example: 49800, description: 'Must equal the order total' })
    @IsInt()
    @Min(0)
    @Max(2_147_483_647)
    amount: number;
}

class PaymentEventDto {
    @ApiProperty({ example: 'evt_123' }) @IsString() @IsNotEmpty() @MaxLength(255) id: string;
    @ApiProperty({ example: PAYMENT_SUCCEEDED })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    type: string;

    // Other event types are acknowledged without inspecting their data.
    @ApiProperty({ type: PaymentDataDto })
    @ValidateIf((e: PaymentEventDto) => e.type === PAYMENT_SUCCEEDED)
    @IsDefined()
    @ValidateNested()
    @Type(() => PaymentDataDto)
    data: PaymentDataDto;
}

/** A guard, so an unsigned body is rejected before it is even validated. */
@Injectable()
class SignatureGuard implements CanActivate {
    private readonly logger = new Logger('Payments');

    constructor(private readonly config: AppConfig) {}

    canActivate(context: ExecutionContext) {
        const req = context.switchToHttp().getRequest<RawBodyRequest<Request>>();
        const { webhookSecret, webhookToleranceSeconds } = this.config;
        if (
            verifySignature(
                req.header('x-signature'),
                req.rawBody,
                webhookSecret,
                webhookToleranceSeconds,
            )
        )
            return true;
        // Never logs the header or body: a forged request is not worth echoing back into the logs.
        this.logger.warn(
            `Rejected a webhook: signature ${req.header('x-signature') ? 'invalid or too old' : 'missing'}`,
        );
        throw new AppError(
            401,
            'INVALID_SIGNATURE',
            'The webhook signature is missing, invalid or too old',
        );
    }
}

@ApiTags('payments')
@Controller('api/payments')
export class WebhookController {
    private readonly logger = new Logger('Payments');

    constructor(
        private readonly database: Database,
        private readonly redis: RedisService,
    ) {}

    @Post('webhook')
    // Signed by the provider, which retries in bursts; a limit here would only drop payments.
    @RateLimit('none')
    @Public()
    @UseGuards(SignatureGuard)
    @HttpCode(200)
    @ApiOperation({
        summary: 'Payment provider webhook',
        description:
            'Marks the order paid. The order stays PLACED until the restaurant accepts it. Each event id takes effect once.',
    })
    @ApiHeader({
        name: 'X-Signature',
        required: true,
        description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
    })
    async webhook(@Body() event: PaymentEventDto) {
        if (event.type !== PAYMENT_SUCCEEDED) {
            this.logger.log(`Webhook ${event.id} ignored: type ${event.type}`);
            return { received: true, outcome: 'IGNORED' };
        }
        const { order_id: orderId, amount } = event.data;

        const outcome = await this.database.db.transaction(async (tx) => {
            const order = await lockOrder(tx, orderId);
            if (!order) {
                this.logger.warn(`Webhook ${event.id} names unknown order ${orderId}`);
                throw notFound('Order');
            }

            const [seen] = await tx
                .select()
                .from(paymentEvents)
                .where(eq(paymentEvents.id, event.id));
            if (seen) return 'DUPLICATE';
            if (amount !== order.total) {
                this.logger.warn(
                    `Event ${event.id} for order ${orderId} has amount ${amount}, expected ${order.total}`,
                );
                throw unprocessable(
                    'AMOUNT_MISMATCH',
                    'The payment amount does not match the order total',
                    { expected: order.total, received: amount },
                );
            }

            const result = order.paidAt
                ? 'ALREADY_PAID'
                : order.status === 'CANCELLED'
                  ? 'REFUND_DUE'
                  : 'PAID';
            // The primary key settles the rare race where one event id arrives for two different orders.
            const inserted = await tx
                .insert(paymentEvents)
                .values({ id: event.id, orderId, amount, outcome: result })
                .onConflictDoNothing()
                .returning();
            if (inserted.length === 0) return 'DUPLICATE';
            if (result === 'ALREADY_PAID') return result;

            await tx
                .update(orders)
                .set({ paidAt: sql`clock_timestamp()`, paymentStatus: result })
                .where(eq(orders.id, orderId));
            await tx.insert(orderEvents).values({
                orderId,
                type: 'PAYMENT_SUCCEEDED',
                data: { event_id: event.id, outcome: result },
            });
            return result;
        });

        const line = `Webhook ${event.id} for order ${orderId}: ${outcome}, amount=${amount}`;
        if (outcome === 'REFUND_DUE') this.logger.warn(`${line} (the order was already cancelled)`);
        else this.logger.log(line);
        if (outcome === 'PAID') await this.redis.orderChanged(orderId);
        return { received: true, outcome };
    }
}
