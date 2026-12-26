import { ConsoleLogger, Logger, type LogLevel } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import type { AuthedRequest } from '../auth/auth.decorators.js';

/** Most severe first. LOG_LEVEL names the quietest level still printed. */
const LEVELS: LogLevel[] = ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'];

export function logLevels(level: string): LogLevel[] {
    const index = LEVELS.indexOf(level as LogLevel);
    if (index < 0) throw new Error(`LOG_LEVEL must be one of ${LEVELS.join(', ')}`);
    return LEVELS.slice(0, index + 1);
}

/** Nest's own logger, as text for people or as one JSON object per line for log collectors. */
export const createLogger = (level: string, json: boolean) =>
    new ConsoleLogger({ logLevels: logLevels(level), json });

// Called every few seconds per rider or client: only shown at debug level unless they fail.
const CHATTY = [
    /^GET \/health$/,
    /^POST \/api\/riders\/[^/]+\/location$/,
    /^GET \/api\/riders\/[^/]+\/offers$/,
];

const http = new Logger('Http');

/**
 * One line per request once its response ends, with status, time, request id and caller.
 * Logs req.path, never req.url: a tracking URL can carry a token in its query string.
 */
export function requestLog(req: Request, res: Response, next: NextFunction) {
    const started = process.hrtime.bigint();
    res.on('close', () => {
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        const { actor, requestId } = req as AuthedRequest & { requestId?: string };
        const route = `${req.method} ${req.path}`;
        const line =
            `${route} ${res.statusCode} ${ms.toFixed(1)} ms req=${requestId ?? '-'}` +
            (actor ? ` actor=${actor.role}:${actor.id}` : '') +
            // A stream the client closed, such as live tracking, ends without finishing.
            (res.writableFinished ? '' : ' closed-by-client');
        if (res.statusCode >= 500) http.warn(line);
        else if (res.statusCode < 400 && CHATTY.some((r) => r.test(route))) http.debug(line);
        else http.log(line);
    });
    next();
}
