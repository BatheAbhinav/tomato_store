import { Body, Controller, Global, HttpCode, Module, Post } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from './auth.decorators.js';
import { LoginDto, RegisterDto } from './auth.dto.js';
import { AuthGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import { TokenService } from './token.service.js';
import { RateLimit, RateLimitGuard } from '../platform/rate-limit.js';

@ApiTags('auth')
@Public()
@Controller('api/auth')
class AuthController {
    constructor(private readonly auth: AuthService) {}

    @Post('register')
    @RateLimit('register')
    @ApiOperation({ summary: 'Create a customer, restaurant or rider account' })
    register(@Body() dto: RegisterDto) {
        return this.auth.register(dto);
    }

    @Post('login')
    @RateLimit('login')
    @HttpCode(200)
    @ApiOperation({ summary: 'Exchange email and password for a JWT' })
    login(@Body() dto: LoginDto) {
        return this.auth.login(dto);
    }
}

@Global()
@Module({
    controllers: [AuthController],
    providers: [
        AuthService,
        TokenService,
        { provide: APP_GUARD, useClass: AuthGuard },
        // Listed after AuthGuard so it runs second and can count signed-in callers by account.
        { provide: APP_GUARD, useClass: RateLimitGuard },
    ],
    exports: [TokenService],
})
export class AuthModule {}
