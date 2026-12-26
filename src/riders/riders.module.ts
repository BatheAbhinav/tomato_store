import { Body, Controller, Get, HttpCode, Logger, Module, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { eq } from 'drizzle-orm';
import { CurrentActor, Roles, type Actor } from '../auth/auth.decorators.js';
import { PointDto } from '../auth/auth.dto.js';
import { Database } from '../platform/db.js';
import { forbidden, notFound } from '../platform/errors.js';
import { UuidPipe } from '../platform/http.js';
import { riders } from '../platform/schema.js';
import { LocationsService } from './locations.service.js';

@ApiTags('riders')
@ApiBearerAuth()
@Controller('api/riders')
class RidersController {
    private readonly logger = new Logger('Riders');

    constructor(
        private readonly locations: LocationsService,
        private readonly database: Database,
    ) {}

    @Post(':id/location')
    @Roles('rider')
    @HttpCode(200)
    @ApiOperation({
        summary: 'Location ping, expected every 5 seconds',
        description: 'A rider silent for 60 seconds goes offline.',
    })
    async ping(
        @CurrentActor() actor: Actor,
        @Param('id', UuidPipe) id: string,
        @Body() dto: PointDto,
    ) {
        if (actor.id !== id) {
            this.logger.warn(`Rider ${actor.id} tried to report the location of rider ${id}`);
            throw forbidden('Riders can only report their own location');
        }
        const { at } = await this.locations.ping(id, dto);
        // Every 5 s per rider, and positions are personal: verbose only.
        this.logger.verbose(`Ping from rider ${id}: ${dto.lat.toFixed(5)},${dto.lng.toFixed(5)}`);
        return { ok: true, recorded_at: at };
    }

    @Get(':id')
    @Roles('rider', 'admin')
    @ApiOperation({ summary: 'Rider availability and last known location' })
    async get(@CurrentActor() actor: Actor, @Param('id', UuidPipe) id: string) {
        if (actor.role === 'rider' && actor.id !== id) throw forbidden();
        const [rider] = await this.database.db.select().from(riders).where(eq(riders.id, id));
        if (!rider) throw notFound('Rider');
        const [online, location] = await Promise.all([
            this.locations.online([id]),
            this.locations.last(id),
        ]);
        return {
            id,
            capacity: rider.capacity,
            active_load: rider.activeLoad,
            online: online.has(id),
            location,
        };
    }
}

@Module({
    controllers: [RidersController],
    providers: [LocationsService],
    exports: [LocationsService],
})
export class RidersModule {}
