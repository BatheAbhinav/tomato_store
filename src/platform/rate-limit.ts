import { Injectable, Logger, Module, SetMetadata, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
    InjectThrottlerOptions,
    InjectThrottlerStorage,
    ThrottlerGuard,
    ThrottlerModule,
    type ThrottlerLimitDetail,
    type ThrottlerModuleOptions,
    type ThrottlerStorage,
} from '@nestjs/throttler';
import type { Request } from 'express';
import type { AuthedRequest } from '../auth/auth.decorators.js';
import { AppConfig } from './config.js';
import { AppError } from './errors.js';
import { RedisService } from './redis.js';

/**
 * How a route is limited. Every limit counts per caller and per route, over one minute:
 * - default: a ceiling far above normal use, against runaway clients and floods
 * - login: per IP and email, against password guessing
 * - register: per IP, against mass sign-ups
 * - support: per caller, because every question can cost a model call
 * - none: not limited (health checks, the signed payment webhook, the test hook)
 */
export type RatePolicy = 'default' | 'login' | 'register' | 'support' | 'none';

const POLICY_KEY = 'rate-limit:policy';
export const RateLimit = (policy: RatePolicy) => SetMetadata(POLICY_KEY, policy);

const WINDOW_MS = 60_000;
type ThrottlerStorageRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>;

const policyOf = (context: ExecutionContext): RatePolicy =>
    (Reflect.getMetadata(POLICY_KEY, context.getHandler()) as RatePolicy | undefined) ??
    (Reflect.getMetadata(POLICY_KEY, context.getClass()) as RatePolicy | undefined) ??
    'default';

// One fixed window per key, plus a block key once the limit is passed, in one round trip.
const INCREMENT = `
local hits = redis.call('INCR', KEYS[1])
if hits == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
local blocked = redis.call('PTTL', KEYS[2])
if blocked > 0 then return {hits, ttl, 1, blocked} end
if hits > tonumber(ARGV[2]) then
  redis.call('SET', KEYS[2], '1', 'PX', ARGV[3])
  return {hits, ttl, 1, tonumber(ARGV[3])}
end
return {hits, ttl, 0, 0}`;

/** Counts in Redis, so every instance shares the same limits. */
@Injectable()
export class RedisThrottlerStorage implements ThrottlerStorage {
    private readonly logger = new Logger('RateLimit');
    private warnedAt = 0;

    constructor(private readonly redis: RedisService) {}

    async increment(
        key: string,
        ttl: number,
        limit: number,
        blockDuration: number,
    ): Promise<ThrottlerStorageRecord> {
        try {
            const [hits, ttlMs, blocked, blockMs] = (await this.redis.client.eval(
                INCREMENT,
                2,
                `ratelimit:${key}`,
                `ratelimit:${key}:blocked`,
                ttl,
                limit,
                blockDuration,
            )) as [number, number, number, number];
            return {
                totalHits: hits,
                timeToExpire: Math.max(0, Math.ceil(ttlMs / 1000)),
                isBlocked: blocked === 1,
                timeToBlockExpire: Math.max(0, Math.ceil(blockMs / 1000)),
            };
        } catch (error) {
            // Fails open: losing Redis must not take the whole API down with it.
            if (Date.now() - this.warnedAt > 60_000) {
                this.warnedAt = Date.now();
                this.logger.warn(
                    `Rate limiting is paused, Redis failed: ${(error as Error).message}`,
                );
            }
            return { totalHits: 0, timeToExpire: 0, isBlocked: false, timeToBlockExpire: 0 };
        }
    }
}

/** Runs after the auth guard, so a signed-in caller is counted by account rather than by IP. */
@Injectable()
export class RateLimitGuard extends ThrottlerGuard {
    private readonly log = new Logger('RateLimit');

    constructor(
        @InjectThrottlerOptions() options: ThrottlerModuleOptions,
        @InjectThrottlerStorage() storage: ThrottlerStorage,
        reflector: Reflector,
        private readonly config: AppConfig,
    ) {
        super(options, storage, reflector);
    }

    protected override async shouldSkip(context: ExecutionContext) {
        return !this.config.rateLimitEnabled || policyOf(context) === 'none';
    }

    protected override async getTracker(req: Record<string, any>) {
        const request = req as AuthedRequest;
        const ip = request.ip ?? 'unknown';
        if (request.actor) return `${request.actor.role}:${request.actor.id}`;
        const email = (request.body as { email?: unknown } | undefined)?.email;
        // Login is keyed by IP and email together, so one guessed account cannot lock out a whole office.
        if (request.path === '/api/auth/login' && typeof email === 'string')
            return `${ip}|${email.trim().toLowerCase()}`;
        return ip;
    }

    protected override async throwThrottlingException(
        context: ExecutionContext,
        detail: ThrottlerLimitDetail,
    ): Promise<void> {
        const req = context.switchToHttp().getRequest<Request & AuthedRequest>();
        const caller = req.actor ? `${req.actor.role}:${req.actor.id}` : `ip ${req.ip}`;
        // The tracker is not logged: for login it holds an email address.
        this.log.warn(
            `Rate limited ${caller} on ${req.method} ${req.path}: ${detail.totalHits} requests, ` +
                `limit ${detail.limit} a minute (${policyOf(context)}), retry in ${detail.timeToBlockExpire} s`,
        );
        throw new AppError(429, 'RATE_LIMITED', 'Too many requests. Try again shortly.', {
            retry_after_seconds: detail.timeToBlockExpire,
            limit_per_minute: detail.limit,
        });
    }
}

@Module({
    imports: [
        ThrottlerModule.forRootAsync({
            inject: [AppConfig, RedisService],
            useFactory: (config: AppConfig, redis: RedisService) => {
                const limits: Record<Exclude<RatePolicy, 'none'>, number> = {
                    default: config.rateLimitPerMinute,
                    login: config.rateLimitLoginPerMinute,
                    register: config.rateLimitRegisterPerMinute,
                    support: config.rateLimitSupportPerMinute,
                };
                return {
                    storage: new RedisThrottlerStorage(redis),
                    throttlers: [
                        {
                            name: 'default',
                            ttl: WINDOW_MS,
                            limit: (context: ExecutionContext) =>
                                limits[policyOf(context) as Exclude<RatePolicy, 'none'>] ??
                                limits.default,
                        },
                    ],
                };
            },
        }),
    ],
})
export class RateLimitModule {}
