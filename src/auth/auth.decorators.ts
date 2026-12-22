import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { Role } from '../platform/schema.js';

export interface Actor {
    id: string;
    role: Role;
}

export interface AuthedRequest extends Request {
    actor?: Actor;
}

export const PUBLIC_KEY = 'auth:public';
export const ROLES_KEY = 'auth:roles';
export const QUERY_TOKEN_KEY = 'auth:query-token';

/** Every route needs a token unless it says otherwise. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);
/** Browser EventSource cannot send headers, so streaming routes may take ?token=. */
export const AllowQueryToken = () => SetMetadata(QUERY_TOKEN_KEY, true);

export const CurrentActor = createParamDecorator(
    (_: unknown, context: ExecutionContext) =>
        context.switchToHttp().getRequest<AuthedRequest>().actor!,
);
