import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import { AppConfig } from './platform/config.js';
import { createLogger } from './platform/logging.js';
import { runMigrations } from './platform/migrate.js';

const config = new AppConfig();
const logger = createLogger(config.logLevel, config.logJson);
Logger.overrideLogger(logger);
const boot = new Logger('Bootstrap');

if (config.runMigrations) {
    await runMigrations(config.databaseUrl);
    boot.log('Database migrations are up to date');
}

const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true, logger });
configureApp(app);
app.enableShutdownHooks();
// A worker listens too, so hosts can health-check it.
await app.listen(config.port, '0.0.0.0');
boot.log(
    `Listening on port ${config.port}: role=${config.role} log_level=${config.logLevel} log_format=${config.logJson ? 'json' : 'text'}`,
);
