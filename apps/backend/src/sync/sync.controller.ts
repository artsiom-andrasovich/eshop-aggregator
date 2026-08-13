import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '@app/common';
import { PrismaService } from '@app/prisma/prisma.service';
import { CircuitBreakerService } from './circuit-breaker.service';
import {
  SyncHistoryQueryDto,
  SyncTriggerQueryDto,
} from './dto/sync-history.dto';
import { SyncService } from './sync.service';

@ApiTags('sync')
@ApiBearerAuth()
@Roles('ADMIN')
@Controller('admin')
export class SyncController {
  constructor(
    private readonly syncService: SyncService,
    private readonly breaker: CircuitBreakerService,
    private readonly prisma: PrismaService,
  ) {}

  @Post('sellers/:id/sync')
  @ApiOperation({
    summary: 'Trigger a synchronization run now (synchronous)',
    description:
      'Pass ?force=true to bypass the mass-deactivation guard for this run ' +
      'only — use it to confirm that a seller really did empty their catalog.',
  })
  async triggerSync(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: SyncTriggerQueryDto,
  ) {
    return this.syncService.syncSeller(id, { force: query.force === 'true' });
  }

  @Get('sellers/:id/sync-runs')
  @ApiOperation({ summary: 'List sync-run history for a seller' })
  async listRuns(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: SyncHistoryQueryDto,
  ) {
    const { page, limit } = query;
    const [items, total] = await this.prisma.$transaction([
      this.prisma.syncRun.findMany({
        where: { sellerId: id },
        orderBy: { startedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.syncRun.count({ where: { sellerId: id } }),
    ]);
    return { items, page, limit, total, totalPages: Math.ceil(total / limit) };
  }

  @Get('sync-runs/:id')
  @ApiOperation({ summary: 'Sync-run detail with counts' })
  async getRun(@Param('id', ParseUUIDPipe) id: string) {
    const run = await this.prisma.syncRun.findUnique({ where: { id } });
    if (!run) throw new NotFoundException('sync run not found');
    return run;
  }

  @Get('sync-runs/:id/quarantine')
  @ApiOperation({ summary: 'Quarantined items for a sync run' })
  async getQuarantine(@Param('id', ParseUUIDPipe) id: string) {
    const run = await this.prisma.syncRun.findUnique({ where: { id } });
    if (!run) throw new NotFoundException('sync run not found');
    return this.prisma.quarantinedItem.findMany({
      where: { syncRunId: id },
      orderBy: { createdAt: 'asc' },
    });
  }

  @Post('sellers/:id/circuit/reset')
  @ApiOperation({ summary: 'Force the seller circuit CLOSED (demo/ops)' })
  async resetCircuit(@Param('id', ParseUUIDPipe) id: string) {
    const health = await this.prisma.sellerHealth.findUnique({
      where: { sellerId: id },
    });
    if (!health) throw new NotFoundException('seller not found');
    await this.breaker.reset(id);
    return this.prisma.sellerHealth.findUnique({ where: { sellerId: id } });
  }
}
