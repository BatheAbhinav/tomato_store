import { Body, Controller, Get, Logger, Module, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { IsInt, IsNotEmpty, IsString, Max, MaxLength, Min } from 'class-validator';
import { and, eq } from 'drizzle-orm';
import { CurrentActor, Roles, type Actor } from '../auth/auth.decorators.js';
import { Database } from '../platform/db.js';
import { forbidden, notFound } from '../platform/errors.js';
import { UuidPipe } from '../platform/http.js';
import { menuItems, restaurants } from '../platform/schema.js';

class CreateMenuItemDto {
    @ApiProperty({ example: 'Margherita' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    name: string;

    @ApiProperty({ example: 24900, description: 'Integer minor units (paise)' })
    @IsInt()
    @Min(1)
    @Max(1_000_000)
    price: number;
}

@ApiTags('restaurants')
@ApiBearerAuth()
@Controller('api/restaurants')
class RestaurantsController {
    private readonly logger = new Logger('Restaurants');

    constructor(private readonly database: Database) {}

    @Get(':id/menu')
    @ApiOperation({ summary: 'List orderable items; use their id as menu_item_id' })
    async menu(@Param('id', UuidPipe) id: string) {
        const [restaurant] = await this.database.db
            .select()
            .from(restaurants)
            .where(eq(restaurants.id, id));
        if (!restaurant) throw notFound('Restaurant');
        const items = await this.database.db
            .select({ id: menuItems.id, name: menuItems.name, price: menuItems.price })
            .from(menuItems)
            .where(and(eq(menuItems.restaurantId, id), eq(menuItems.available, true)))
            .orderBy(menuItems.name);
        return { restaurant_id: id, currency: 'INR', items };
    }

    @Post(':id/menu')
    @Roles('restaurant')
    @ApiOperation({ summary: 'Add a menu item to your own restaurant' })
    async addItem(
        @CurrentActor() actor: Actor,
        @Param('id', UuidPipe) id: string,
        @Body() dto: CreateMenuItemDto,
    ) {
        if (actor.id !== id) throw forbidden();
        const [item] = await this.database.db
            .insert(menuItems)
            .values({ restaurantId: id, name: dto.name, price: dto.price })
            .returning({ id: menuItems.id, name: menuItems.name, price: menuItems.price });
        this.logger.log(`Restaurant ${id} added menu item ${item!.id}: price=${item!.price}`);
        return item;
    }
}

@Module({ controllers: [RestaurantsController] })
export class RestaurantsModule {}
