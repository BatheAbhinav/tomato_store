import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
    IsEmail,
    IsIn,
    IsNotEmpty,
    IsNumber,
    IsOptional,
    IsString,
    Max,
    MaxLength,
    Min,
    MinLength,
    ValidateNested,
} from 'class-validator';

/** Latitude stops at 85.05 because Redis GEO does. */
export class PointDto {
    @ApiProperty({ example: 12.9716, minimum: -85.05, maximum: 85.05 })
    @IsNumber()
    @Min(-85.05)
    @Max(85.05)
    lat: number;

    @ApiProperty({ example: 77.5946, minimum: -180, maximum: 180 })
    @IsNumber()
    @Min(-180)
    @Max(180)
    lng: number;
}

const lowerEmail = () =>
    Transform(({ value }: { value: unknown }) =>
        typeof value === 'string' ? value.trim().toLowerCase() : value,
    );

export class RegisterDto {
    @ApiProperty({ example: 'asha@example.com' })
    @lowerEmail()
    @IsEmail()
    @MaxLength(254)
    email: string;

    // bcrypt reads at most 72 bytes.
    @ApiProperty({ example: 'correct-horse', minLength: 8, maxLength: 72 })
    @IsString()
    @MinLength(8)
    @MaxLength(72)
    password: string;

    @ApiProperty({ example: 'Asha' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    name: string;

    @ApiProperty({
        enum: ['customer', 'restaurant', 'rider'],
        description: 'Admins cannot self-register',
    })
    @IsIn(['customer', 'restaurant', 'rider'])
    role: 'customer' | 'restaurant' | 'rider';

    @ApiPropertyOptional({
        type: PointDto,
        description: 'Required for restaurants; default delivery address for customers',
    })
    @IsOptional()
    @ValidateNested()
    @Type(() => PointDto)
    location?: PointDto;
}

export class LoginDto {
    @ApiProperty({ example: 'asha@example.com' })
    @lowerEmail()
    @IsEmail()
    email: string;

    @ApiProperty({ example: 'correct-horse' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(72)
    password: string;
}
