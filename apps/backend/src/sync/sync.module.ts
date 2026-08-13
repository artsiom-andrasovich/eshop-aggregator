import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { CircuitBreakerService } from './circuit-breaker.service';
import { SellerApiClient } from './seller-api.client';
import { SyncController } from './sync.controller';
import { SyncScheduler } from './sync.scheduler';
import { SyncService } from './sync.service';

@Module({
  imports: [ScheduleModule.forRoot()],
  controllers: [SyncController],
  providers: [
    SellerApiClient,
    CircuitBreakerService,
    SyncService,
    SyncScheduler,
  ],
  exports: [SyncService],
})
export class SyncModule {}
