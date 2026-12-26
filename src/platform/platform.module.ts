import { Controller, Get, Global, Module } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/auth.decorators.js';
import { AppConfig } from './config.js';
import { Database } from './db.js';
import { AppError } from './errors.js';
import { QueueService } from './queue.js';
import { RedisService } from './redis.js';
import { RateLimit } from './rate-limit.js';

@ApiTags('health')
@Controller('health')
class HealthController {
    constructor(
        private readonly database: Database,
        private readonly redis: RedisService,
    ) {}

    @Public()
    @RateLimit('none')
    @Get()
    @ApiOperation({ summary: 'Checks Postgres and Redis' })
    async health() {
        const [postgres, redis] = await Promise.allSettled([
            this.database.pool.query('SELECT 1'),
            this.redis.client.ping(),
        ]);
        const checks = {
            postgres: postgres.status === 'fulfilled',
            redis: redis.status === 'fulfilled',
        };
        if (!checks.postgres || !checks.redis)
            throw new AppError(503, 'UNHEALTHY', 'A dependency is unavailable', checks);
        return { status: 'ok', checks };
    }
}

@Global()
@Module({
    controllers: [HealthController],
    providers: [
        { provide: AppConfig, useFactory: () => new AppConfig() },
        Database,
        RedisService,
        QueueService,
    ],
    exports: [AppConfig, Database, RedisService, QueueService],
})
export class PlatformModule {}
