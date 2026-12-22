import { ParseUUIDPipe } from '@nestjs/common';
import { badRequest } from './errors.js';

/** Path ids must be UUIDs; anything else is a 400 rather than a database error. */
export const UuidPipe = new ParseUUIDPipe({
    exceptionFactory: () => badRequest('VALIDATION_ERROR', 'Path parameters must be valid UUIDs'),
});
