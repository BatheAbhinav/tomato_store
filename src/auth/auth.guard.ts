import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError, forbidden } from '../platform/errors.js';
import type { Role } from '../platform/schema.js';
import { PUBLIC_KEY, QUERY_TOKEN_KEY, ROLES_KEY, type AuthedRequest } from './auth.decorators.js';
import { TokenService } from './token.service.js';

@Injectable()
export class AuthGuard implements CanActivate {
    constructor(
        private readonly reflector: Reflector,
        private readonly tokens: TokenService,
    ) {}

    async canActivate(context: ExecutionContext) {
        const meta = <T>(key: string) =>
            this.reflector.getAllAndOverride<T | undefined>(key, [
                context.getHandler(),
                context.getClass(),
            ]);
        if (meta<boolean>(PUBLIC_KEY)) return true;

        const req = context.switchToHttp().getRequest<AuthedRequest>();
        const [scheme, bearer] = (req.headers.authorization ?? '').split(' ');
        const query = req.query.token;
        const token =
            scheme?.toLowerCase() === 'bearer' && bearer
                ? bearer
                : meta<boolean>(QUERY_TOKEN_KEY) && typeof query === 'string'
                  ? query
                  : undefined;
        if (!token) throw new AppError(401, 'UNAUTHORIZED', 'A bearer token is required');

        req.actor = await this.tokens.verify(token);
        const roles = meta<Role[]>(ROLES_KEY);
        if (roles && !roles.includes(req.actor.role))
            throw forbidden(`This action requires role: ${roles.join(' or ')}`);
        return true;
    }
}
