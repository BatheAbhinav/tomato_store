import { ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ErrorFilter, requestId, validationError } from './platform/errors.js';
import { requestLog } from './platform/logging.js';
import { AppConfig } from './platform/config.js';

/** Shared by the server and the tests, so both run the same pipeline. */
export function configureApp(app: NestExpressApplication) {
    app.disable('x-powered-by');
    // Behind a proxy, req.ip would otherwise be the proxy's address, and every client would share one limit.
    const hops = app.get(AppConfig).trustProxyHops;
    if (hops > 0) app.set('trust proxy', hops);
    app.use(requestId);
    app.use(requestLog);
    app.enableCors({
        exposedHeaders: [
            'Idempotency-Replayed',
            'X-Request-Id',
            'Retry-After',
            'X-RateLimit-Limit',
            'X-RateLimit-Remaining',
            'X-RateLimit-Reset',
        ],
    });
    app.useGlobalPipes(
        new ValidationPipe({ whitelist: true, transform: true, exceptionFactory: validationError }),
    );
    app.useGlobalFilters(new ErrorFilter());

    const document = SwaggerModule.createDocument(
        app,
        new DocumentBuilder()
            .setTitle('Tomato API')
            .setDescription(
                'Orders, dispatch and live tracking. Every error is `{"error": {"code", "message", "details", "request_id"}}`. ' +
                    'Money is in integer minor units (paise).',
            )
            .setVersion('1.0')
            .addBearerAuth()
            .build(),
    );
    SwaggerModule.setup('docs', app, document, { jsonDocumentUrl: 'docs/openapi.json' });
}
