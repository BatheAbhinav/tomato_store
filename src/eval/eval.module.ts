import { randomUUID } from 'node:crypto';
import { Body, Controller, HttpCode, Logger, Module, Post } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDefined, IsInt, IsOptional, Max, Min, ValidateNested } from 'class-validator';
import { Public } from '../auth/auth.decorators.js';
import { PointDto } from '../auth/auth.dto.js';
import { TokenService } from '../auth/token.service.js';
import { AppConfig } from '../platform/config.js';
import { Database } from '../platform/db.js';
import { AppError } from '../platform/errors.js';
import { customers, menuItems, restaurants, riders, users, type Role } from '../platform/schema.js';
import { RateLimit } from '../platform/rate-limit.js';

class CreateActorsDto {
    @ApiPropertyOptional({ example: 3, maximum: 500 })
    @IsOptional()
    @IsInt()
    @Min(0)
    @Max(500)
    riders: number = 0;
    @ApiPropertyOptional({ example: 1, maximum: 500 })
    @IsOptional()
    @IsInt()
    @Min(0)
    @Max(500)
    restaurants: number = 0;
    @ApiPropertyOptional({ example: 1, maximum: 500 })
    @IsOptional()
    @IsInt()
    @Min(0)
    @Max(500)
    customers: number = 0;
    @ApiProperty({ type: PointDto })
    @IsDefined()
    @ValidateNested()
    @Type(() => PointDto)
    near: PointDto;
    @ApiPropertyOptional({ example: 2, maximum: 20 })
    @IsOptional()
    @IsInt()
    @Min(1)
    @Max(20)
    rider_capacity: number = 2;
}

const MENU = [
    { name: 'Butter Chicken', price: 34900 },
    { name: 'Garlic Naan', price: 6900 },
    { name: 'Margherita Pizza', price: 24900 },
];

/** Test hook. Hands out tokens without credentials, so it only exists when EVAL_ENABLED is set. */
@ApiTags('eval')
@Controller('api/eval')
class EvalController {
    private readonly logger = new Logger('Eval');

    constructor(
        private readonly database: Database,
        private readonly tokens: TokenService,
        private readonly config: AppConfig,
    ) {}

    @Post('actors')
    @RateLimit('none')
    @Public()
    @HttpCode(200)
    @ApiOperation({
        summary: 'Create test riders, restaurants and customers (needs EVAL_ENABLED=true)',
        description:
            'Restaurants sit exactly at `near`, each with a menu. Customers live about 1.5 km away. Riders are offline until their first location ping.',
    })
    async createActors(@Body() dto: CreateActorsDto) {
        if (!this.config.evalEnabled)
            throw new AppError(404, 'NOT_FOUND', 'Cannot POST /api/eval/actors');
        const make = (count: number, role: Role) =>
            Promise.all(
                Array.from({ length: count }, async () => {
                    const id = randomUUID();
                    return { id, token: await this.tokens.sign({ id, role }) };
                }),
            );
        const [r, s, c] = await Promise.all([
            make(dto.riders, 'rider'),
            make(dto.restaurants, 'restaurant'),
            make(dto.customers, 'customer'),
        ]);
        const home = { lat: Math.max(-85, Math.min(85, dto.near.lat + 0.0135)), lng: dto.near.lng };

        await this.database.db.transaction(async (tx) => {
            const accounts = (list: { id: string }[], role: Role) =>
                list.map(({ id }, i) => ({ id, role, name: `Eval ${role} ${i + 1}` }));
            const all = [
                ...accounts(r, 'rider'),
                ...accounts(s, 'restaurant'),
                ...accounts(c, 'customer'),
            ];
            if (all.length) await tx.insert(users).values(all);
            if (r.length)
                await tx
                    .insert(riders)
                    .values(r.map(({ id }) => ({ id, capacity: dto.rider_capacity })));
            if (s.length) {
                await tx
                    .insert(restaurants)
                    .values(s.map(({ id }) => ({ id, lat: dto.near.lat, lng: dto.near.lng })));
                await tx
                    .insert(menuItems)
                    .values(s.flatMap(({ id }) => MENU.map((m) => ({ ...m, restaurantId: id }))));
            }
            if (c.length) await tx.insert(customers).values(c.map(({ id }) => ({ id, ...home })));
        });
        this.logger.log(
            `Created test accounts: riders=${r.length} (capacity ${dto.rider_capacity}) restaurants=${s.length} ` +
                `customers=${c.length} near=${dto.near.lat.toFixed(3)},${dto.near.lng.toFixed(3)}`,
        );
        return {
            riders: r.map((rider) => ({ ...rider, capacity: dto.rider_capacity })),
            restaurants: s,
            customers: c,
        };
    }
}

@Module({ controllers: [EvalController] })
export class EvalModule {}
