import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type Seller } from '@prisma/client';
import { SellerProductPageSchema } from '@eshop/shared';
import { PrismaService } from '@app/prisma/prisma.service';
import type { CreateSellerInput } from './dto/create-seller.dto';
import type { UpdateSellerInput } from './dto/update-seller.dto';
import {
  type SellerDetail,
  type SellerListItem,
  type SellerSummary,
  toSellerDetail,
  toSellerListItem,
  toSellerSummary,
} from './seller.mapper';

const PROBE_TIMEOUT_MS = 5000;
const RECENT_SYNC_RUNS = 10;

export interface ProbeResult {
  reachable: boolean;
  httpStatus: number | null;
  latencyMs: number;
  contractValid: boolean;
  sampleItemCount: number;
  error: string | null;
}

@Injectable()
export class SellersService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Create a seller AND its SellerHealth row atomically. The nested `create`
   * runs inside Prisma's implicit transaction, so nothing downstream ever sees
   * a seller without a health row. A duplicate (normalized) baseUrl surfaces as
   * a 409, never a raw Prisma error.
   */
  public async create(dto: CreateSellerInput): Promise<SellerSummary> {
    try {
      const seller = await this.prisma.seller.create({
        data: {
          name: dto.name,
          baseUrl: dto.baseUrl,
          apiKey: dto.apiKey ?? null,
          enabled: dto.enabled ?? true,
          health: {
            create: { circuitState: 'CLOSED' },
          },
        },
      });
      return toSellerSummary(seller);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          `A seller with baseUrl "${dto.baseUrl}" already exists`,
        );
      }
      throw error;
    }
  }

  /**
   * List sellers with a health summary and offer count. offerCount is computed
   * with a SINGLE grouped query across all sellers (no per-seller N+1); the
   * latest sync run is fetched via Prisma's batched nested `take: 1`.
   */
  public async findAll(): Promise<SellerListItem[]> {
    const sellers = await this.prisma.seller.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        health: true,
        syncRuns: { orderBy: { startedAt: 'desc' }, take: 1 },
      },
    });

    const grouped = await this.prisma.offer.groupBy({
      by: ['sellerId'],
      _count: { _all: true },
    });
    const countBySeller = new Map(
      grouped.map((row) => [row.sellerId, row._count._all]),
    );

    return sellers.map((seller) =>
      toSellerListItem(seller, countBySeller.get(seller.id) ?? 0),
    );
  }

  public async findOne(id: string): Promise<SellerDetail> {
    const seller = await this.prisma.seller.findUnique({
      where: { id },
      include: {
        health: true,
        syncRuns: { orderBy: { startedAt: 'desc' }, take: RECENT_SYNC_RUNS },
      },
    });
    if (!seller) {
      throw new NotFoundException(`Seller ${id} not found`);
    }
    return toSellerDetail(seller);
  }

  public async update(
    id: string,
    dto: UpdateSellerInput,
  ): Promise<SellerSummary> {
    await this.getSellerOrThrow(id);
    const seller = await this.prisma.seller.update({
      where: { id },
      // Prisma ignores `undefined` fields in `data`, and `dto.apiKey` already
      // distinguishes "not provided" (undefined) from "clear it" (null).
      data: {
        name: dto.name,
        apiKey: dto.apiKey,
        enabled: dto.enabled,
      },
    });
    return toSellerSummary(seller);
  }

  /**
   * Soft delete by default (enabled=false). Hard delete only with force=true
   * AND zero offers; a hard delete of a seller that still has offers is a 409.
   */
  public async remove(id: string, force: boolean): Promise<void> {
    await this.getSellerOrThrow(id);

    if (!force) {
      await this.prisma.seller.update({
        where: { id },
        data: { enabled: false },
      });
      return;
    }

    const offerCount = await this.prisma.offer.count({
      where: { sellerId: id },
    });
    if (offerCount > 0) {
      throw new ConflictException(
        `Cannot hard-delete seller ${id}: ${offerCount} offer(s) still reference it`,
      );
    }
    await this.prisma.seller.delete({ where: { id } });
  }

  /**
   * Connectivity probe: a single GET {baseUrl}/products?page=1&limit=1 with a
   * 5s timeout. Read-only — writes no offers, creates no SyncRun, touches no
   * circuit state.
   */
  public async probe(id: string): Promise<ProbeResult> {
    const seller = await this.getSellerOrThrow(id);
    const url = `${seller.baseUrl}/products?page=1&limit=1`;
    const startedAt = Date.now();

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        headers: seller.apiKey ? { 'X-API-Key': seller.apiKey } : {},
      });
    } catch (error) {
      return {
        reachable: false,
        httpStatus: null,
        latencyMs: Date.now() - startedAt,
        contractValid: false,
        sampleItemCount: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const latencyMs = Date.now() - startedAt;
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return {
        reachable: true,
        httpStatus: response.status,
        latencyMs,
        contractValid: false,
        sampleItemCount: 0,
        error: 'Response body was not valid JSON',
      };
    }

    const parsed = SellerProductPageSchema.safeParse(body);
    if (!parsed.success) {
      return {
        reachable: true,
        httpStatus: response.status,
        latencyMs,
        contractValid: false,
        sampleItemCount: 0,
        error: 'Response did not match the seller product page contract',
      };
    }

    return {
      reachable: true,
      httpStatus: response.status,
      latencyMs,
      contractValid: true,
      sampleItemCount: parsed.data.items.length,
      error: null,
    };
  }

  private async getSellerOrThrow(id: string): Promise<Seller> {
    const seller = await this.prisma.seller.findUnique({ where: { id } });
    if (!seller) {
      throw new NotFoundException(`Seller ${id} not found`);
    }
    return seller;
  }
}
