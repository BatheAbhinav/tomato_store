import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import { AppConfig } from './platform/config.js';
import { runMigrations } from './platform/migrate.js';

const config = new AppConfig();
if (config.runMigrations) await runMigrations(config.databaseUrl);

const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
configureApp(app);
app.enableShutdownHooks();
// A worker listens too, so hosts can health-check it.
await app.listen(config.port, '0.0.0.0');
