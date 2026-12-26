import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module.js';
import { DispatchModule } from './dispatch/dispatch.module.js';
import { EvalModule } from './eval/eval.module.js';
import { OrdersModule } from './orders/orders.module.js';
import { PaymentsModule } from './payments/payments.module.js';
import { PlatformModule } from './platform/platform.module.js';
import { RestaurantsModule } from './restaurants/restaurants.module.js';
import { RidersModule } from './riders/riders.module.js';
import { SupportModule } from './support/support.module.js';
import { TrackingModule } from './tracking/tracking.module.js';
import { RateLimitModule } from './platform/rate-limit.js';

@Module({
    imports: [
        PlatformModule,
        RateLimitModule,
        AuthModule,
        RestaurantsModule,
        OrdersModule,
        PaymentsModule,
        RidersModule,
        DispatchModule,
        TrackingModule,
        SupportModule,
        EvalModule,
    ],
})
export class AppModule {}
