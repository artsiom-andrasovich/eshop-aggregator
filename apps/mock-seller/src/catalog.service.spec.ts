import { SellerProductPageSchema } from '@eshop/shared';
import { CatalogService } from './catalog.service';
import { FailModeService } from './fail-mode';
import type { SellerConfig } from './config';

function cfg(over: Partial<SellerConfig> = {}): SellerConfig {
  return {
    sellerId: 'mock-a',
    sliceStart: 0,
    sliceSize: 100,
    port: 4001,
    failMode: 'none',
    flakyFailures: 2,
    ...over,
  };
}

describe('CatalogService', () => {
  it('produces a catalog that conforms to SellerProductPageSchema', () => {
    const svc = new CatalogService(cfg());
    const page = svc.page(1, 100);
    expect(SellerProductPageSchema.safeParse(page).success).toBe(true);
  });

  it('generates slice + 20 private products', () => {
    const svc = new CatalogService(cfg({ sliceSize: 100 }));
    expect(svc.size).toBe(120);
    const priv = svc.page(1, 1000).items.filter((p) => p.gtin == null);
    expect(priv).toHaveLength(20);
  });

  it('is deterministic for the same SELLER_ID', () => {
    const a = new CatalogService(cfg());
    const b = new CatalogService(cfg());
    expect(JSON.stringify(a.page(1, 1000))).toBe(JSON.stringify(b.page(1, 1000)));
  });

  it('overlapping slices share GTINs but at different prices per seller', () => {
    const a = new CatalogService(cfg({ sellerId: 'mock-a', sliceStart: 0 }));
    const c = new CatalogService(cfg({ sellerId: 'mock-c', sliceStart: 25 }));
    const aByGtin = new Map(
      a.page(1, 1000).items.filter((p) => p.gtin).map((p) => [p.gtin, p]),
    );
    const shared = c
      .page(1, 1000)
      .items.filter((p) => p.gtin && aByGtin.has(p.gtin));
    expect(shared.length).toBeGreaterThan(0);
    for (const cp of shared) {
      const ap = aByGtin.get(cp.gtin)!;
      expect(ap.name).toBe(cp.name); // same pool entry
      expect(ap.price.priceMinorCents).not.toBe(cp.price.priceMinorCents);
    }
  });
});

describe('FailModeService flaky window', () => {
  it('fails the first N requests then succeeds and resets', () => {
    const svc = new FailModeService(cfg({ flakyFailures: 2 }));
    expect(svc.shouldFlakyFail('list')).toBe(true);
    expect(svc.shouldFlakyFail('list')).toBe(true);
    expect(svc.shouldFlakyFail('list')).toBe(false);
    // counter reset -> window repeats
    expect(svc.shouldFlakyFail('list')).toBe(true);
  });

  it('tracks an independent window per endpoint', () => {
    const svc = new FailModeService(cfg({ flakyFailures: 2 }));
    // Exhaust the 'list' window entirely...
    expect(svc.shouldFlakyFail('list')).toBe(true);
    expect(svc.shouldFlakyFail('list')).toBe(true);
    expect(svc.shouldFlakyFail('list')).toBe(false);
    // ...'detail' still needs its own two failures before it succeeds.
    expect(svc.shouldFlakyFail('detail')).toBe(true);
    expect(svc.shouldFlakyFail('detail')).toBe(true);
    expect(svc.shouldFlakyFail('detail')).toBe(false);
  });

  it('setMode resets both endpoints windows', () => {
    const svc = new FailModeService(cfg({ flakyFailures: 2 }));
    expect(svc.shouldFlakyFail('list')).toBe(true);
    expect(svc.shouldFlakyFail('detail')).toBe(true);
    svc.setMode('flaky');
    expect(svc.shouldFlakyFail('list')).toBe(true);
    expect(svc.shouldFlakyFail('list')).toBe(true);
    expect(svc.shouldFlakyFail('detail')).toBe(true);
    expect(svc.shouldFlakyFail('detail')).toBe(true);
  });
});
