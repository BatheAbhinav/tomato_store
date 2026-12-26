import { Controller, Get, HttpCode, Module, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentActor, Roles, type Actor } from '../auth/auth.decorators.js';
import { forbidden } from '../platform/errors.js';
import { UuidPipe } from '../platform/http.js';
import { RidersModule } from '../riders/riders.module.js';
import { DispatchService } from './dispatch.service.js';
import { DispatchWorker } from './dispatch.worker.js';
import { OffersService } from './offers.service.js';

@ApiTags('riders')
@ApiBearerAuth()
@Controller('api/riders/:id/offers')
class OffersController {
    constructor(private readonly offers: OffersService) {}

    @Get()
    @Roles('rider', 'admin')
    @ApiOperation({ summary: 'Live offers for a rider' })
    async list(@CurrentActor() actor: Actor, @Param('id', UuidPipe) id: string) {
        if (actor.role === 'rider' && actor.id !== id) throw forbidden();
        return { offers: await this.offers.live(id) };
    }

    @Post(':offerId/accept')
    @Roles('rider')
    @HttpCode(200)
    @ApiOperation({
        summary: 'Accept an offer within 30 seconds',
        description: 'Repeating an accept is a 200. A lapsed or withdrawn offer is a 409.',
    })
    accept(
        @CurrentActor() actor: Actor,
        @Param('id', UuidPipe) id: string,
        @Param('offerId', UuidPipe) offerId: string,
    ) {
        if (actor.id !== id) throw forbidden();
        return this.offers.accept(id, offerId);
    }
}

@Module({
    imports: [RidersModule],
    controllers: [OffersController],
    providers: [DispatchService, DispatchWorker, OffersService],
    exports: [DispatchService],
})
export class DispatchModule {}
