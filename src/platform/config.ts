import { randomBytes } from 'node:crypto';
import { logLevels } from './logging.js';

const bool = (v: string | undefined, fallback: boolean) =>
    v === undefined || v === '' ? fallback : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());

function num(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
    return value;
}

function required(name: string): string {
    const value = process.env[name];
    if (!value) throw new Error(`Missing required environment variable ${name}`);
    return value;
}

export type ProcessRole = 'api' | 'worker' | 'all';

/** Every setting comes from the environment, so any host that runs a container works. */
export class AppConfig {
    readonly port = num('PORT', 3000);
    readonly role: ProcessRole;
    readonly databaseUrl = required('DATABASE_URL');
    /** Per process. The queue adds up to 7 more connections. */
    readonly dbPoolMax = num('DB_POOL_MAX', 20);
    readonly redisUrl = required('REDIS_URL');
    readonly runMigrations = bool(process.env.RUN_MIGRATIONS, true);
    /** fatal, error, warn, log, debug or verbose: the quietest level printed. */
    readonly logLevel = process.env.LOG_LEVEL || 'log';
    /** LOG_FORMAT=json prints one JSON object per line, for log collectors. */
    readonly logJson = (process.env.LOG_FORMAT || 'text').toLowerCase() === 'json';

    readonly jwtSecret: string;
    readonly webhookSecret = required('WEBHOOK_SECRET');
    readonly webhookToleranceSeconds = num('WEBHOOK_TOLERANCE_SECONDS', 300);
    readonly evalEnabled = bool(process.env.EVAL_ENABLED, false);
    readonly adminEmail = process.env.ADMIN_EMAIL || undefined;
    readonly adminPassword = process.env.ADMIN_PASSWORD || undefined;

    readonly offerTtlSeconds = num('OFFER_TTL_SECONDS', 30);
    readonly dispatchRadiusM = num('DISPATCH_RADIUS_M', 5000);
    readonly dispatchConcurrency = num('DISPATCH_CONCURRENCY', 8);
    readonly sweepIntervalMs = num('SWEEP_INTERVAL_MS', 2000);
    readonly riderOfflineSeconds = num('RIDER_OFFLINE_SECONDS', 60);
    readonly riderSpeedKmh = num('RIDER_SPEED_KMH', 22);

    /** Requests a minute, per caller and per route. See src/platform/rate-limit.ts. */
    readonly rateLimitEnabled = bool(process.env.RATE_LIMIT_ENABLED, true);
    readonly rateLimitPerMinute = num('RATE_LIMIT_PER_MINUTE', 3000);
    readonly rateLimitLoginPerMinute = num('RATE_LIMIT_LOGIN_PER_MINUTE', 10);
    readonly rateLimitRegisterPerMinute = num('RATE_LIMIT_REGISTER_PER_MINUTE', 20);
    readonly rateLimitSupportPerMinute = num('RATE_LIMIT_SUPPORT_PER_MINUTE', 30);
    /** Proxies in front of the app, so req.ip is the client's address and not the proxy's. 0 trusts none. */
    readonly trustProxyHops = Number(process.env.TRUST_PROXY_HOPS || 0);

    readonly supportModel = process.env.SUPPORT_MODEL || 'gemini-3.1-flash-lite';
    readonly supportTimeoutMs = num('SUPPORT_TIMEOUT_MS', 8000);
    readonly geminiApiKey = process.env.GEMINI_API_KEY || undefined;
    /** Only for tests, which point the SDK at a local stand-in. */
    readonly geminiBaseUrl = process.env.GEMINI_BASE_URL || undefined;

    constructor() {
        const role = process.env.ROLE || 'all';
        if (role !== 'api' && role !== 'worker' && role !== 'all')
            throw new Error('ROLE must be api, worker or all');
        this.role = role;
        logLevels(this.logLevel); // Fails fast on a misspelt level.
        if (!Number.isInteger(this.trustProxyHops) || this.trustProxyHops < 0)
            throw new Error('TRUST_PROXY_HOPS must be a whole number, 0 or more');

        const secret = process.env.JWT_SECRET;
        if (secret && secret.length < 16)
            throw new Error('JWT_SECRET must be at least 16 characters');
        if (!secret && process.env.NODE_ENV === 'production')
            throw new Error('JWT_SECRET is required in production');
        this.jwtSecret = secret || randomBytes(32).toString('hex');
    }

    get runsWorker() {
        return this.role !== 'api';
    }
}
