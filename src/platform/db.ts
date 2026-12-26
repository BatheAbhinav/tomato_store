import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import pg from 'pg';
import { AppConfig } from './config.js';
import * as schema from './schema.js';

export type Db = NodePgDatabase<typeof schema>;
/** Functions that must run inside a transaction take a Tx, so no query can escape it. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

@Injectable()
export class Database implements OnApplicationShutdown {
    readonly pool: pg.Pool;
    readonly db: Db;

    constructor(config: AppConfig) {
        this.pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.dbPoolMax });
        const logger = new Logger('Database');
        // An idle client failing, such as after a database restart; the pool replaces it.
        this.pool.on('error', (error) => logger.error(`Idle connection failed: ${error.message}`));
        logger.log(`Connection pool ready: max=${config.dbPoolMax}`);
        this.db = drizzle(this.pool, { schema });
    }

    async onApplicationShutdown() {
        await this.pool.end();
    }
}
