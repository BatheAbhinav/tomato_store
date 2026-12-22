import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AppConfig } from '../platform/config.js';
import { AppError } from '../platform/errors.js';
import type { Actor } from './auth.decorators.js';

@Injectable()
export class TokenService {
    private readonly jwt: JwtService;

    constructor(config: AppConfig) {
        this.jwt = new JwtService({
            secret: config.jwtSecret,
            signOptions: { algorithm: 'HS256', expiresIn: '24h' },
            verifyOptions: { algorithms: ['HS256'] },
        });
    }

    sign(actor: Actor): Promise<string> {
        return this.jwt.signAsync({ sub: actor.id, role: actor.role });
    }

    async verify(token: string): Promise<Actor> {
        try {
            const { sub, role } = await this.jwt.verifyAsync<{ sub: string; role: Actor['role'] }>(
                token,
            );
            return { id: sub, role };
        } catch {
            throw new AppError(401, 'UNAUTHORIZED', 'The token is invalid or expired');
        }
    }
}
