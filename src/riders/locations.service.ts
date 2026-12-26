import { Injectable } from '@nestjs/common';
import { AppConfig } from '../platform/config.js';
import type { Point } from '../platform/geo.js';
import { RedisService, riderChannel } from '../platform/redis.js';

const GEO_KEY = 'riders:geo';
const SEEN_KEY = 'riders:seen';
const lastKey = (riderId: string) => `rider:${riderId}:last`;

export interface RiderLocation extends Point {
    at: string;
}

// Checks and removes in one step, so a ping that lands mid-sweep cannot be lost.
const REMOVE_SILENT = `
local ids = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 1000)
if #ids > 0 then
  redis.call('ZREM', KEYS[1], unpack(ids))
  redis.call('ZREM', KEYS[2], unpack(ids))
end
return #ids`;

/** Pings touch only Redis: one round trip each, no Postgres write. */
@Injectable()
export class LocationsService {
    constructor(
        private readonly redis: RedisService,
        private readonly config: AppConfig,
    ) {}

    async ping(riderId: string, point: Point): Promise<RiderLocation> {
        const now = Date.now();
        const location: RiderLocation = {
            lat: point.lat,
            lng: point.lng,
            at: new Date(now).toISOString(),
        };
        const payload = JSON.stringify(location);
        const results = await this.redis.client
            .multi()
            .geoadd(GEO_KEY, point.lng, point.lat, riderId)
            .zadd(SEEN_KEY, now, riderId)
            .set(lastKey(riderId), payload, 'EX', 3600)
            .publish(riderChannel(riderId), payload)
            .exec();
        const failed = results?.find(([error]) => error);
        if (!results || failed) throw failed?.[0] ?? new Error('Location update was aborted');
        return location;
    }

    /** Last known position, kept for an hour so tracking still shows something after a signal loss. */
    async last(riderId: string): Promise<RiderLocation | null> {
        const raw = await this.redis.client.get(lastKey(riderId));
        return raw ? (JSON.parse(raw) as RiderLocation) : null;
    }

    async online(riderIds: string[]): Promise<Set<string>> {
        if (riderIds.length === 0) return new Set();
        const scores = await this.redis.client.zmscore(SEEN_KEY, ...riderIds);
        const cutoff = this.cutoff();
        return new Set(riderIds.filter((_, i) => scores[i] != null && Number(scores[i]) > cutoff));
    }

    /** Online riders within the radius, nearest first. */
    async nearby(point: Point, radiusM: number): Promise<{ riderId: string; distanceM: number }[]> {
        const rows = (await this.redis.client.call(
            'GEOSEARCH',
            GEO_KEY,
            'FROMLONLAT',
            point.lng,
            point.lat,
            'BYRADIUS',
            radiusM,
            'm',
            'ASC',
            'WITHDIST',
        )) as [string, string][];
        const online = await this.online(rows.map(([id]) => id));
        return rows
            .filter(([id]) => online.has(id))
            .map(([riderId, d]) => ({ riderId, distanceM: Math.round(Number(d)) }));
    }

    async removeSilent(): Promise<number> {
        return Number(
            await this.redis.client.eval(REMOVE_SILENT, 2, GEO_KEY, SEEN_KEY, this.cutoff()),
        );
    }

    private cutoff() {
        return Date.now() - this.config.riderOfflineSeconds * 1000;
    }
}
