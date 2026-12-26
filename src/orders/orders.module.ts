import { Body, Controller, Get, Headers, HttpCode, Module, Param, Post, Res } from '@nestjs/common';
import {
    ApiBearerAuth,
    ApiCreatedResponse,
    ApiHeader,
    ApiOkResponse,
    ApiOperation,
    ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentActor, Roles, type Actor } from '../auth/auth.decorators.js';
import { badRequest } from '../platform/errors.js';
import { UuidPipe } from '../platform/http.js';
import { RidersModule } from '../riders/riders.module.js';
import { CreateOrderDto, OrderResponse, UpdateStatusDto } from './orders.dto.js';
import { OrdersService } from './orders.service.js';

@ApiTags('orders')
@ApiBearerAuth()
@Controller('api/orders')
class OrdersController {
    constructor(private readonly orders: OrdersService) { }

    @Post()
    @Roles('customer')
    @ApiOperation({
        summary: 'Place an order',
        description:
            'Repeating the same Idempotency-Key and body returns the original order with `Idempotency-Replayed: true`. ' +
            'The same key with a different body is a 422. The total is computed from the menu.',
    })
    @ApiHeader({
        name: 'Idempotency-Key',
        required: true,
        description: '1 to 200 characters, unique per customer',
    })
    @ApiCreatedResponse({ type: OrderResponse })
    async create(
        @CurrentActor() actor: Actor,
        @Headers('idempotency-key') key: string | undefined,
        @Body() dto: CreateOrderDto,
        @Res({ passthrough: true }) res: Response,
    ) {
        if (!key?.trim() || key.length > 200) {
            throw badRequest(
                'IDEMPOTENCY_KEY_REQUIRED',
                'Send an Idempotency-Key header of 1 to 200 characters',
            );
        }
        const { order, replayed } = await this.orders.create(actor, key, dto);
        if (replayed) res.setHeader('Idempotency-Replayed', 'true');
        return this.orders.present(order);
    }

    @Get(':id')
    @ApiOperation({ summary: 'Read an order (its participants and admins)' })
    @ApiOkResponse({ type: OrderResponse })
    async get(@CurrentActor() actor: Actor, @Param('id', UuidPipe) id: string) {
        return this.orders.present(await this.orders.findVisible(actor, id));
    }

    @Post(':id/status')
    @HttpCode(200)
    @ApiOperation({
        summary: 'Move an order to its next status',
        description:
            'PLACED → ACCEPTED → READY (restaurant), READY → PICKED_UP → DELIVERED (assigned rider). ACCEPTED needs a successful ' +
            'payment. Customers may cancel until ACCEPTED, restaurants and admins until READY. Illegal moves are a 409; ' +
            'repeating the current status is a 200 with no effect.',
    })
    @ApiOkResponse({ type: OrderResponse })
    async updateStatus(
        @CurrentActor() actor: Actor,
        @Param('id', UuidPipe) id: string,
        @Body() dto: UpdateStatusDto,
    ) {
        return this.orders.present(
            await this.orders.updateStatus(actor, id, dto.status, dto.reason),
        );
    }
}

@Module({
    imports: [RidersModule],
    controllers: [OrdersController],
    providers: [OrdersService],
    exports: [OrdersService],
})
export class OrdersModule { }
