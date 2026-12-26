import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

const MIGRATION_LOCK = 727_001;

/** Applies pending migrations. The advisory lock lets several instances start together. */
export async function runMigrations(databaseUrl: string) {
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    try {
        await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
        await migrate(drizzle(client), {
            migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)),
        });
    } finally {
        await client.end();
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('Missing required environment variable DATABASE_URL');
    await runMigrations(url);
    console.log('Database migrations are up to date');
}
