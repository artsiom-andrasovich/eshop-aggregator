import {
  BadRequestException,
  Controller,
  Get,
  Param,
  Query,
  Res,
} from '@nestjs/common';
import { ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import type { SellerProduct } from '@eshop/shared';
import { CatalogService } from './catalog.service';
import { FailModeService, type FlakyEndpoint } from './fail-mode';
import {
  applyTransportFault,
  MALFORMED_ITEM_BODY,
  schemaViolatingProduct,
} from './fault';

const MAX_LIMIT = 100;

const QuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  // REJECT an over-large limit rather than clamping it. A silent clamp is a
  // catalog-truncation trap: a client that paginates with
  // `items.length < limit -> stop` (which is exactly what the sync engine does)
  // would ask for 150, get a clamped 100, and conclude the catalog was
  // exhausted — importing a truncated catalog under a SUCCESS run. This also
  // matches the no-silent-clamping policy the aggregator's own query schema
  // states in packages/shared/src/schemas/catalog.ts.
  limit: z.coerce.number().int().positive().max(MAX_LIMIT).default(50),
});

@ApiTags('products')
@Controller('products')
export class ProductsController {
  constructor(
    private readonly catalog: CatalogService,
    private readonly failMode: FailModeService,
  ) {}

  private resolveMode(fail: string | undefined, endpoint: FlakyEndpoint): string {
    const mode = this.failMode.resolve(fail);
    if (mode === null) {
      throw new BadRequestException(`Unknown fail mode: ${fail}`);
    }
    if (mode === 'flaky') {
      return this.failMode.shouldFlakyFail(endpoint) ? '503' : 'none';
    }
    return mode;
  }

  @Get()
  @ApiQuery({ name: 'page', required: false, example: 1 })
  @ApiQuery({
    name: 'limit',
    required: false,
    example: 50,
    description: `1..${MAX_LIMIT}; anything larger is a 400, never a clamp.`,
  })
  @ApiQuery({ name: 'fail', required: false })
  @ApiOkResponse({ description: 'A page of seller products (SellerProductPage).' })
  async list(
    @Query('fail') fail: string | undefined,
    @Res() res: Response,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<void> {
    const parsed = QuerySchema.safeParse({
      page: rawQuery.page,
      limit: rawQuery.limit,
    });
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      );
    }
    const { page, limit } = parsed.data; // limit is already bounded by the schema

    const mode = this.resolveMode(fail, 'list');

    if (await applyTransportFault(res, mode)) return;

    const built = this.catalog.page(page, limit);

    if (mode === 'invalid-schema') {
      // 200 + valid JSON that violates the contract.
      res.status(200).json({ items: [schemaViolatingProduct()], total: 1 });
      return;
    }

    if (mode === 'partial' && built.items.length > 0) {
      // Valid page except ONE item that violates the schema.
      const items: unknown[] = [...built.items];
      items[0] = schemaViolatingProduct();
      res.status(200).json({ items, total: built.total });
      return;
    }

    res.status(200).json(built);
  }

  @Get(':externalId')
  @ApiQuery({ name: 'fail', required: false })
  @ApiOkResponse({ description: 'A single seller product (SellerProduct).' })
  async detail(
    @Param('externalId') externalId: string,
    @Query('fail') fail: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const mode = this.resolveMode(fail, 'detail');

    // Break an ITEM here, not a page envelope — this endpoint returns a bare
    // SellerProduct.
    if (await applyTransportFault(res, mode, MALFORMED_ITEM_BODY)) return;

    // A detail response carries exactly ONE item, so "the whole payload
    // violates the contract" (invalid-schema) and "one item of this response
    // violates the contract" (partial) are the same thing here. Without the
    // `partial` arm this endpoint silently ignored the mode and answered with a
    // perfectly valid product — a fault you could request but never observe.
    if (mode === 'invalid-schema' || mode === 'partial') {
      res.status(200).json(schemaViolatingProduct());
      return;
    }

    const product: SellerProduct | undefined =
      this.catalog.findByExternalId(externalId);
    if (!product) {
      res
        .status(404)
        .json({ statusCode: 404, message: `No product ${externalId}` });
      return;
    }
    res.status(200).json(product);
  }
}
