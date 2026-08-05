import { ConflictException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '@app/prisma/prisma.service';
import { SellersService } from '../sellers.service';
import { resetDb } from '../test-utils';
import { createSellerSchema } from './create-seller.dto';

describe('createSellerSchema baseUrl normalization', () => {
  it('strips trailing slashes so slash variants normalize equal', () => {
    const a = createSellerSchema.parse({ name: 'A', baseUrl: 'http://x:4001' });
    const b = createSellerSchema.parse({
      name: 'B',
      baseUrl: 'http://x:4001/',
    });
    const c = createSellerSchema.parse({
      name: 'C',
      baseUrl: 'http://x:4001///',
    });
    expect(a.baseUrl).toBe('http://x:4001');
    expect(b.baseUrl).toBe('http://x:4001');
    expect(c.baseUrl).toBe('http://x:4001');
  });

  it('accepts https and preserves paths minus trailing slash', () => {
    const r = createSellerSchema.parse({
      name: 'A',
      baseUrl: 'https://api.seller.io/v1/',
    });
    expect(r.baseUrl).toBe('https://api.seller.io/v1');
  });

  it.each(['not-a-url', 'ftp://x:4001', 'ws://x:4001', '//x:4001', 'x:4001'])(
    'rejects non-http(s)/relative URL %s',
    (bad) => {
      expect(
        createSellerSchema.safeParse({ name: 'A', baseUrl: bad }).success,
      ).toBe(false);
    },
  );
});

describe('trailing-slash variants collide -> 409 (DB unique)', () => {
  let prisma: PrismaClient;
  let service: SellersService;

  beforeAll(async () => {
    prisma = new PrismaClient();
    await prisma.$connect();
    service = new SellersService(prisma as unknown as PrismaService);
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await resetDb(prisma);
  });

  it('http://x:4001 and http://x:4001/ collide', async () => {
    // Mimic the ZodValidationPipe: parse (normalize) before the service.
    const first = createSellerSchema.parse({
      name: 'A',
      baseUrl: 'http://x:4001',
    });
    const second = createSellerSchema.parse({
      name: 'B',
      baseUrl: 'http://x:4001/',
    });
    await service.create(first);
    await expect(service.create(second)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(await prisma.seller.count()).toBe(1);
  });
});
