import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { NotificationsService } from '../notifications/notifications.service';
import { PhoneChangeController } from './phone-change.controller';
import { PhoneChangeModule } from './phone-change.module';
import { PhoneChangeService } from './phone-change.service';

/** Stands in for NotificationsModule, whose BullMQ queue would reach for Redis. */
@Module({
  providers: [
    { provide: NotificationsService, useValue: { dispatch: jest.fn() } },
  ],
  exports: [NotificationsService],
})
class StubNotificationsModule {}

describe('PhoneChangeModule wiring', () => {
  // The REAL modules the change imports (auth, social auth, phone
  // verification, accounts), with only the database, storage and the
  // notification queue swapped out. A provider another module doesn't
  // export (the proof, the session) fails here, and so does an import
  // cycle, instead of at app start.
  it('Nest can resolve PUT /me/phone and everything the change uses', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              SOCIAL_VERIFIER: 'fake',
              PHONE_VERIFIER: 'fake',
              PUSH_SENDER: 'fake',
              LOGIN_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString(
                'base64',
              ),
              VERIFICATION_CODE_SECRET: 'v'.repeat(32),
            }),
          ],
        }),
        EventEmitterModule.forRoot(),
        PrismaModule,
        StorageModule, // global in the app; AccountsService presigns photos
        PhoneChangeModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue({})
      .overrideProvider(StorageService)
      .useValue({})
      .overrideModule(NotificationsModule)
      .useModule(StubNotificationsModule)
      .compile();

    expect(moduleRef.get(PhoneChangeController)).toBeInstanceOf(
      PhoneChangeController,
    );
    expect(moduleRef.get(PhoneChangeService)).toBeInstanceOf(
      PhoneChangeService,
    );
    await moduleRef.close();
  });
});
