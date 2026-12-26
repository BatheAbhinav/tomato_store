import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { AppConfig } from '../platform/config.js';
import { Database } from '../platform/db.js';
import { AppError, badRequest, conflict } from '../platform/errors.js';
import { customers, restaurants, riders, users } from '../platform/schema.js';
import type { LoginDto, RegisterDto } from './auth.dto.js';
import { TokenService } from './token.service.js';

// Compared when the account does not exist, so login timing does not reveal which emails are registered.
const DUMMY_HASH = bcrypt.hashSync('no-such-user', 10);

@Injectable()
export class AuthService implements OnModuleInit {
    private readonly logger = new Logger('Auth');

    constructor(
        private readonly database: Database,
        private readonly tokens: TokenService,
        private readonly config: AppConfig,
    ) {}

    async onModuleInit() {
        const { adminEmail, adminPassword } = this.config;
        if (!adminEmail || !adminPassword) return;
        await this.database.db
            .insert(users)
            .values({
                role: 'admin',
                name: 'Admin',
                email: adminEmail.toLowerCase(),
                passwordHash: await bcrypt.hash(adminPassword, 10),
            })
            .onConflictDoNothing();
        this.logger.log('Admin account is ready');
    }

    async register(dto: RegisterDto) {
        if (dto.role === 'restaurant' && !dto.location) {
            throw badRequest('VALIDATION_ERROR', 'Request validation failed', [
                { field: 'location', messages: ['location is required for restaurants'] },
            ]);
        }
        const passwordHash = await bcrypt.hash(dto.password, 10);
        const id = await this.database.db.transaction(async (tx) => {
            const [user] = await tx
                .insert(users)
                .values({ role: dto.role, name: dto.name, email: dto.email, passwordHash })
                .onConflictDoNothing()
                .returning({ id: users.id });
            if (!user) {
                this.logger.log(`Registration refused: email already in use (role=${dto.role})`);
                throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
            }
            if (dto.role === 'restaurant')
                await tx.insert(restaurants).values({ id: user.id, ...dto.location! });
            if (dto.role === 'customer')
                await tx.insert(customers).values({ id: user.id, ...dto.location });
            if (dto.role === 'rider') await tx.insert(riders).values({ id: user.id });
            return user.id;
        });
        // Ids only: emails and names stay out of the logs.
        this.logger.log(`Registered ${dto.role}:${id}`);
        return { id, role: dto.role, token: await this.tokens.sign({ id, role: dto.role }) };
    }

    async login(dto: LoginDto) {
        const [user] = await this.database.db
            .select()
            .from(users)
            .where(eq(users.email, dto.email));
        const valid = await bcrypt.compare(dto.password, user?.passwordHash ?? DUMMY_HASH);
        if (!user || !valid) {
            this.logger.warn(
                user
                    ? `Login failed: wrong password for ${user.role}:${user.id}`
                    : 'Login failed: no such account',
            );
            throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
        }
        this.logger.log(`Logged in ${user.role}:${user.id}`);
        return {
            id: user.id,
            role: user.role,
            token: await this.tokens.sign({ id: user.id, role: user.role }),
        };
    }
}
