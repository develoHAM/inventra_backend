import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Env, validateEnv } from './config/env.schema';
import { DomainErrorFilter } from './common/errors/domain-error.filter';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { AuthorizationModule } from './authorization/authorization.module';
import { CompaniesModule } from './companies/companies.module';
import { CategoriesModule } from './categories/categories.module';
import { BrandsModule } from './brands/brands.module';
import { ProductsModule } from './products/products.module';
import { StoresModule } from './stores/stores.module';
import { CornersModule } from './corners/corners.module';
import { ProfilesModule } from './profiles/profiles.module';
import { PlacementsModule } from './placements/placements.module';
import { InventoryModule } from './inventory/inventory.module';
import { OrdersModule } from './orders/orders.module';
import { AuditsModule } from './audits/audits.module';
import { ReservationsModule } from './reservations/reservations.module';
import { ScheduleModule } from '@nestjs/schedule';
import { StorageModule } from './storage/storage.module';
import { SpreadsheetModule } from './spreadsheet/spreadsheet.module';
import { BullModule } from '@nestjs/bullmq';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { NotificationsModule } from './notifications/notifications.module';
import { DevicesModule } from './devices/devices.module';
import { EmailVerificationModule } from './email-verification/email-verification.module';
import { SocialAuthModule } from './social-auth/social-auth.module';
import { AccountDeletionModule } from './account-deletion/account-deletion.module';
import { PhoneChangeModule } from './phone-change/phone-change.module';
import { RateLimitModule } from './rate-limit/rate-limit.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
    }),
    ScheduleModule.forRoot(),
    EventEmitterModule.forRoot(),
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        connection: {
          host: config.get('REDIS_HOST', { infer: true }),
          port: config.get('REDIS_PORT', { infer: true }),
          password: config.get('REDIS_PASSWORD', { infer: true }),
        },
        prefix: config.get('BULLMQ_PREFIX', { infer: true }),
      }),
    }),
    NotificationsModule,
    DevicesModule,
    EmailVerificationModule,
    SocialAuthModule,
    AccountDeletionModule, // DELETE /me
    PhoneChangeModule, // PUT /me/phone
    PrismaModule,
    RateLimitModule, // the rate-limit Redis and the wrong-password counters
    StorageModule,
    SpreadsheetModule,
    AuthModule,
    AuthorizationModule,
    CompaniesModule,
    CategoriesModule,
    BrandsModule,
    ProductsModule,
    StoresModule,
    CornersModule,
    ProfilesModule,
    PlacementsModule,
    InventoryModule,
    OrdersModule,
    AuditsModule,
    ReservationsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    { provide: APP_FILTER, useClass: DomainErrorFilter }, // every route
  ],
})
export class AppModule {}
