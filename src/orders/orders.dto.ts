import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
    ArrayMaxSize,
    ArrayMinSize,
    IsArray,
    IsIn,
    IsInt,
    IsOptional,
    IsString,
    IsUUID,
    Max,
    MaxLength,
    Min,
    ValidateNested,
} from 'class-validator';
import { PointDto } from '../auth/auth.dto.js';
import { ORDER_STATUSES, type OrderStatus } from '../platform/schema.js';

export class OrderItemDto {
    @ApiProperty({ format: 'uuid', description: 'From GET /api/restaurants/{id}/menu' })
    @IsUUID()
    menu_item_id: string;

    @ApiProperty({ example: 2, minimum: 1, maximum: 20 })
    @IsInt()
    @Min(1)
    @Max(20)
    quantity: number;
}

export class CreateOrderDto {
    @ApiProperty({ format: 'uuid' })
    @IsUUID()
    restaurant_id: string;

    @ApiProperty({ type: [OrderItemDto] })
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(50)
    @ValidateNested({ each: true })
    @Type(() => OrderItemDto)
    items: OrderItemDto[];

    @ApiPropertyOptional({
        type: PointDto,
        description: "Defaults to the customer's saved location",
    })
    @IsOptional()
    @ValidateNested()
    @Type(() => PointDto)
    dropoff?: PointDto;

    @ApiPropertyOptional({ example: 'Ring the bell twice', maxLength: 500 })
    @IsOptional()
    @IsString()
    @MaxLength(500)
    note?: string;
}

export class UpdateStatusDto {
    @ApiProperty({ enum: ORDER_STATUSES })
    @IsIn(ORDER_STATUSES)
    status: OrderStatus;

    @ApiPropertyOptional({ description: 'Recorded in the order history', maxLength: 500 })
    @IsOptional()
    @IsString()
    @MaxLength(500)
    reason?: string;
}

export class OrderResponse {
    @ApiProperty({ format: 'uuid' }) id: string;
    @ApiProperty({ enum: ORDER_STATUSES }) status: OrderStatus;
    @ApiProperty({
        example: 49800,
        description: 'Integer minor units (paise). The payment webhook amount must equal this.',
    })
    total: number;
    @ApiProperty({ example: 'INR' }) currency: string;
    @ApiProperty({ enum: ['UNPAID', 'PAID', 'REFUND_DUE'] }) payment_status: string;
    @ApiProperty({ format: 'uuid' }) customer_id: string;
    @ApiProperty({ format: 'uuid' }) restaurant_id: string;
    @ApiProperty({ format: 'uuid', nullable: true, type: String }) rider_id: string | null;
    @ApiProperty({ type: 'array', items: { type: 'object' } }) items: object[];
    @ApiProperty({ nullable: true, type: String }) note: string | null;
    @ApiProperty({ type: PointDto }) pickup: PointDto;
    @ApiProperty({ type: PointDto }) dropoff: PointDto;
    @ApiProperty({
        nullable: true,
        type: Number,
        description: 'Seconds to delivery; null once cancelled',
    })
    eta_seconds: number | null;
    @ApiProperty() promised_at: Date;
    @ApiProperty() placed_at: Date;
    @ApiProperty({ nullable: true, type: Date }) paid_at: Date | null;
    @ApiProperty({ nullable: true, type: Date }) accepted_at: Date | null;
    @ApiProperty({ nullable: true, type: Date }) ready_at: Date | null;
    @ApiProperty({ nullable: true, type: Date }) assigned_at: Date | null;
    @ApiProperty({ nullable: true, type: Date }) picked_up_at: Date | null;
    @ApiProperty({ nullable: true, type: Date }) delivered_at: Date | null;
    @ApiProperty({ nullable: true, type: Date }) cancelled_at: Date | null;
}
