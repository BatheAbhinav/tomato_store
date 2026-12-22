import { randomUUID } from 'node:crypto';
import {
    Catch,
    HttpException,
    Logger,
    type ArgumentsHost,
    type ExceptionFilter,
    type ValidationError,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/** The only exception type application code throws. */
export class AppError extends HttpException {
    constructor(
        status: number,
        readonly code: string,
        message: string,
        readonly details: unknown = null,
    ) {
        super(message, status);
    }
}

export const badRequest = (code: string, message: string, details?: unknown) =>
    new AppError(400, code, message, details);
export const forbidden = (message = 'You do not have access to this resource') =>
    new AppError(403, 'FORBIDDEN', message);
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, message: string, details?: unknown) =>
    new AppError(409, code, message, details);
export const unprocessable = (code: string, message: string, details?: unknown) =>
    new AppError(422, code, message, details);

const flatten = (errors: ValidationError[], prefix = ''): { field: string; messages: string[] }[] =>
    errors.flatMap((e) => {
        const field = prefix ? `${prefix}.${e.property}` : e.property;
        const own = e.constraints ? [{ field, messages: Object.values(e.constraints) }] : [];
        return [...own, ...flatten(e.children ?? [], field)];
    });

export const validationError = (errors: ValidationError[]) =>
    badRequest('VALIDATION_ERROR', 'Request validation failed', flatten(errors));

const DEFAULT_CODES: Record<number, string> = {
    400: 'BAD_REQUEST',
    401: 'UNAUTHORIZED',
    403: 'FORBIDDEN',
    404: 'NOT_FOUND',
    405: 'METHOD_NOT_ALLOWED',
    413: 'PAYLOAD_TOO_LARGE',
    415: 'UNSUPPORTED_MEDIA_TYPE',
    429: 'RATE_LIMITED',
};

export interface RequestWithId extends Request {
    requestId?: string;
}

export function requestId(req: RequestWithId, res: Response, next: NextFunction) {
    const incoming = req.header('x-request-id');
    req.requestId = incoming && /^[\w.-]{1,100}$/.test(incoming) ? incoming : randomUUID();
    res.setHeader('x-request-id', req.requestId);
    next();
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
    private readonly logger = new Logger('Http');

    catch(error: unknown, host: ArgumentsHost) {
        const http = host.switchToHttp();
        const req = http.getRequest<RequestWithId>();
        const res = http.getResponse<Response>();

        let status = 500;
        let code = 'INTERNAL_ERROR';
        let message = 'Something went wrong';
        let details: unknown = null;

        if (error instanceof AppError) {
            status = error.getStatus();
            ({ code, message, details } = error);
        } else {
            // Nest exceptions, plus body-parser errors, which carry a plain statusCode.
            const raw =
                error instanceof HttpException
                    ? error.getStatus()
                    : Number((error as { statusCode?: unknown } | null)?.statusCode);
            if (raw >= 400 && raw < 500) {
                status = raw;
                code = DEFAULT_CODES[raw] ?? 'BAD_REQUEST';
                message = (error as Error).message;
            }
        }

        if (status >= 500) {
            // req.path, never req.url: a tracking URL can carry a token in its query string.
            this.logger.error(
                `${req.method} ${req.path} ${req.requestId}: ${(error as Error)?.stack ?? String(error)}`,
            );
        }
        if (res.headersSent) return void res.end();
        res.status(status).json({
            error: { code, message, details: details ?? null, request_id: req.requestId ?? null },
        });
    }
}
