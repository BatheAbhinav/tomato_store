import { Body, Controller, Get, HttpCode, Module, Post, Query } from '@nestjs/common';
import {
    ApiBearerAuth,
    ApiOperation,
    ApiProperty,
    ApiPropertyOptional,
    ApiTags,
} from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
    IsInt,
    IsNotEmpty,
    IsOptional,
    IsString,
    IsUUID,
    Max,
    MaxLength,
    Min,
} from 'class-validator';
import { CurrentActor, Roles, type Actor } from '../auth/auth.decorators.js';
import { OrdersModule } from '../orders/orders.module.js';
import { RidersModule } from '../riders/riders.module.js';
import { SupportAgent } from './agent.js';
import { GeminiAgent } from './gemini.agent.js';
import { DelayService } from './delay.service.js';
import { SupportService } from './support.service.js';
import { SupportTools } from './support.tools.js';
import { RateLimit } from '../platform/rate-limit.js';

class AskDto {
    @ApiProperty({ example: 'Where is my order?', maxLength: 1000 })
    @IsString()
    @IsNotEmpty()
    @MaxLength(1000)
    question: string;

    @ApiPropertyOptional({
        format: 'uuid',
        description: 'Defaults to the newest order in progress',
    })
    @IsOptional()
    @IsUUID()
    order_id?: string;
}

class DelaysQuery {
    @ApiPropertyOptional({ default: 24, maximum: 168 })
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    @Max(168)
    hours: number = 24;
}

@ApiTags('support')
@ApiBearerAuth()
@Controller('api/support')
class SupportController {
    constructor(private readonly support: SupportService) {}

    @Post('ask')
    @RateLimit('support')
    @HttpCode(200)
    @ApiOperation({
        summary: 'Ask about an order in plain language',
        description:
            '`facts` always comes from the database. `source` is `gemini`, or `fallback` when Gemini is not configured, too slow, or ' +
            'said something the order data contradicts.',
    })
    ask(@CurrentActor() actor: Actor, @Body() dto: AskDto) {
        return this.support.ask(actor, dto.question, dto.order_id);
    }
}

@ApiTags('ops')
@ApiBearerAuth()
@Controller('api/ops')
class OpsController {
    constructor(private readonly delays: DelayService) {}

    @Get('delays')
    @Roles('admin')
    @ApiOperation({
        summary: 'Delay reasons across recent orders, with the 50 latest-running orders',
    })
    summary(@Query() query: DelaysQuery) {
        return this.delays.summary(query.hours);
    }
}

@Module({
    imports: [OrdersModule, RidersModule],
    controllers: [SupportController, OpsController],
    providers: [
        SupportTools,
        SupportService,
        DelayService,
        { provide: SupportAgent, useClass: GeminiAgent },
    ],
})
export class SupportModule {}
