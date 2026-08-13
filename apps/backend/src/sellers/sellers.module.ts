import { Module } from '@nestjs/common';
import { SellersController } from './sellers.controller';
import { SellersService } from './sellers.service';

/**
 * PrismaModule is @Global, so no explicit import is required here.
 *
 * SellersService is NOT exported: nothing outside this module injects it
 * (SyncModule owns its own seller reads). Add the export back only when a real
 * consumer imports SellersModule.
 */
@Module({
  controllers: [SellersController],
  providers: [SellersService],
})
export class SellersModule {}
