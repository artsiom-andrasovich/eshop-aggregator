import { Controller, Get, Inject } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { SELLER_CONFIG } from './config';
import type { SellerConfig } from './config';
import { CatalogService } from './catalog.service';
import { FailModeService } from './fail-mode';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    @Inject(SELLER_CONFIG) private readonly config: SellerConfig,
    private readonly catalog: CatalogService,
    private readonly failMode: FailModeService,
  ) {}

  @Get()
  @ApiOkResponse({ description: 'Liveness plus this instance identity.' })
  health() {
    return {
      status: 'ok',
      sellerId: this.config.sellerId,
      catalogSize: this.catalog.size,
      failMode: this.failMode.getMode(),
    };
  }
}
