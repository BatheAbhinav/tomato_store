import { Controller, Module, Param, Sse, type MessageEvent } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Observable } from 'rxjs';
import { AllowQueryToken, CurrentActor, type Actor } from '../auth/auth.decorators.js';
import { OrdersModule } from '../orders/orders.module.js';
import { UuidPipe } from '../platform/http.js';
import { RidersModule } from '../riders/riders.module.js';
import { TrackingService } from './tracking.service.js';

@ApiTags('tracking')
@ApiBearerAuth()
@Controller('api/orders')
class TrackingController {
    constructor(private readonly tracking: TrackingService) {}

    @Sse(':id/track')
    @AllowQueryToken()
    @ApiProduces('text/event-stream')
    @ApiQuery({
        name: 'token',
        required: false,
        description: 'JWT, for browser EventSource which cannot send headers',
    })
    @ApiOperation({
        summary: 'Live order tracking (Server-Sent Events)',
        description:
            'Events: `snapshot` first, `status` on each change, `location` on each rider ping, `heartbeat` every 15 s, and `end` when the ' +
            'order is delivered or cancelled. All but `heartbeat` carry order_id, status, rider (id, location) and eta_seconds.',
    })
    track(
        @CurrentActor() actor: Actor,
        @Param('id', UuidPipe) id: string,
    ): Promise<Observable<MessageEvent>> {
        return this.tracking.open(actor, id);
    }
}

@Module({
    imports: [OrdersModule, RidersModule],
    controllers: [TrackingController],
    providers: [TrackingService],
})
export class TrackingModule {}
