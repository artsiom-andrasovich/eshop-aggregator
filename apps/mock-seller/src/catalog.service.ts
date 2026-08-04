import { Inject, Injectable, Logger } from '@nestjs/common';
import { faker } from '@faker-js/faker';
import type { Currency, SellerProduct } from '@eshop/shared';
import { SELLER_CONFIG } from './config';
import type { SellerConfig } from './config';

/**
 * The whole catalog is generated in memory at boot from @faker-js/faker with
 * fixed seeds, so:
 *  - the 150-product GLOBAL pool is identical in EVERY instance (seeded from a
 *    constant), giving each shared product a stable GTIN;
 *  - each seller takes an overlapping slice of that pool, so the same GTIN
 *    appears in multiple sellers;
 *  - price/stock for shared products are re-rolled PER SELLER (seeded from
 *    SELLER_ID), so the same GTIN carries a different price at each seller;
 *  - 20 private products (gtin: null) are seeded from SELLER_ID too.
 * Same SELLER_ID => byte-identical catalog across restarts.
 */

const GLOBAL_POOL_SEED = 987654321; // CONSTANT — shared by all instances.
const GLOBAL_POOL_SIZE = 150;
const GTIN_BASE = 4000000000000;
const PRIVATE_PRODUCT_COUNT = 20;
const CURRENCIES: readonly Currency[] = ['PLN', 'EUR', 'USD'];

/** Stable, order-independent 32-bit hash of a string for seeding. */
function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

interface PoolEntry {
  poolIndex: number;
  gtin: string;
  name: string;
  description: string;
  categoryPath: string;
  sku: string;
  images: string[];
  currency: Currency;
  updatedAt: string;
}

@Injectable()
export class CatalogService {
  private readonly logger = new Logger(CatalogService.name);
  private readonly items: SellerProduct[];
  private readonly byExternalId: Map<string, SellerProduct>;

  constructor(@Inject(SELLER_CONFIG) private readonly config: SellerConfig) {
    this.items = this.build();
    this.byExternalId = new Map(this.items.map((p) => [p.externalId, p]));
    // Log the EFFECTIVE slice: build() clamps the end to the pool size, so
    // `sliceStart + sliceSize` can overstate what this instance actually holds.
    const sliceEnd = Math.max(
      config.sliceStart,
      Math.min(config.sliceStart + config.sliceSize, GLOBAL_POOL_SIZE),
    );
    this.logger.log(
      `Catalog for seller "${config.sellerId}": ${this.items.length} products ` +
        `(pool slice ${config.sliceStart}..${sliceEnd} of ${GLOBAL_POOL_SIZE} ` +
        `+ ${PRIVATE_PRODUCT_COUNT} private)`,
    );
    if (config.sliceStart >= GLOBAL_POOL_SIZE) {
      this.logger.warn(
        `SELLER_SLICE_START=${config.sliceStart} is at or past the ${GLOBAL_POOL_SIZE}-product ` +
          `pool: this seller serves NO shared (gtin-carrying) products`,
      );
    }
  }

  get size(): number {
    return this.items.length;
  }

  /** One page. `total` is the full catalog size, not the page size. */
  page(pageNum: number, limit: number): { items: SellerProduct[]; total: number } {
    const start = (pageNum - 1) * limit;
    return {
      items: this.items.slice(start, start + limit),
      total: this.items.length,
    };
  }

  findByExternalId(externalId: string): SellerProduct | undefined {
    return this.byExternalId.get(externalId);
  }

  private build(): SellerProduct[] {
    const pool = this.buildGlobalPool();
    const products: SellerProduct[] = [];

    // ---- Shared slice, priced per seller -------------------------------
    const sliceEnd = Math.min(
      this.config.sliceStart + this.config.sliceSize,
      pool.length,
    );
    faker.seed(hashString(this.config.sellerId));
    for (let i = this.config.sliceStart; i < sliceEnd; i++) {
      const entry = pool[i];
      products.push({
        externalId: `${this.config.sellerId}-P${String(entry.poolIndex).padStart(4, '0')}`,
        name: entry.name,
        description: entry.description,
        categoryPath: entry.categoryPath,
        price: {
          priceMinorCents: faker.number.int({ min: 199, max: 250000 }),
          currency: entry.currency,
        },
        stock: faker.number.int({ min: 0, max: 500 }),
        sku: entry.sku,
        gtin: entry.gtin,
        images: entry.images,
        updatedAt: entry.updatedAt,
      });
    }

    // ---- Private products (gtin: null), seeded from SELLER_ID ----------
    faker.seed(hashString(this.config.sellerId) ^ 0x5eed);
    for (let i = 0; i < PRIVATE_PRODUCT_COUNT; i++) {
      products.push({
        externalId: `${this.config.sellerId}-PRIV-${String(i).padStart(3, '0')}`,
        name: faker.commerce.productName(),
        description: faker.commerce.productDescription(),
        categoryPath: `${faker.commerce.department()} > ${faker.commerce.product()}`,
        price: {
          priceMinorCents: faker.number.int({ min: 199, max: 250000 }),
          currency: faker.helpers.arrayElement(CURRENCIES),
        },
        stock: faker.number.int({ min: 0, max: 500 }),
        sku: faker.string.alphanumeric(10).toUpperCase(),
        gtin: null,
        images: [faker.image.url(), faker.image.url()],
        updatedAt: faker.date
          .between({ from: '2024-01-01', to: '2024-12-31' })
          .toISOString(),
      });
    }

    return products;
  }

  private buildGlobalPool(): PoolEntry[] {
    faker.seed(GLOBAL_POOL_SEED);
    const pool: PoolEntry[] = [];
    for (let index = 0; index < GLOBAL_POOL_SIZE; index++) {
      pool.push({
        poolIndex: index,
        gtin: String(GTIN_BASE + index),
        name: faker.commerce.productName(),
        description: faker.commerce.productDescription(),
        categoryPath: `${faker.commerce.department()} > ${faker.commerce.product()}`,
        sku: faker.string.alphanumeric(10).toUpperCase(),
        images: [faker.image.url(), faker.image.url()],
        currency: faker.helpers.arrayElement(CURRENCIES),
        updatedAt: faker.date
          .between({ from: '2024-01-01', to: '2024-12-31' })
          .toISOString(),
      });
    }
    return pool;
  }
}
