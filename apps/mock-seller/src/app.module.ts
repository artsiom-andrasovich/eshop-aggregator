import { Module } from '@nestjs/common';
import { loadConfig, SELLER_CONFIG } from './config';
import { CatalogService } from './catalog.service';
import { FailModeService } from './fail-mode';
import { ProductsController } from './products.controller';
import { HealthController } from './health.controller';
import { AdminController } from './admin.controller';

@Module({
  controllers: [ProductsController, HealthController, AdminController],
  providers: [
    { provide: SELLER_CONFIG, useFactory: loadConfig },
    CatalogService,
    FailModeService,
  ],
})
export class AppModule {}
