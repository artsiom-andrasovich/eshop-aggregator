import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { RolesGuard } from '@app/common';
import { JwtAuthGuard } from '@app/auth/guards/jwt-auth.guard';
import { JwtStrategy } from '@app/auth/strategies/jwt.strategy';
import { PrismaService } from '@app/prisma/prisma.service';
import { UsersService } from '@app/users/users.service';
import { SellersController } from './sellers.controller';
import { SellersService } from './sellers.service';
import { resetDb } from './test-utils';

const ANY_ID = '11111111-1111-1111-1111-111111111111';

// Every admin route, so we can assert 401/403 across the whole surface.
const routes: Array<{
  method: 'get' | 'post' | 'patch' | 'delete';
  path: string;
}> = [
  { method: 'post', path: '/admin/sellers' },
  { method: 'get', path: '/admin/sellers' },
  { method: 'get', path: `/admin/sellers/${ANY_ID}` },
  { method: 'patch', path: `/admin/sellers/${ANY_ID}` },
  { method: 'delete', path: `/admin/sellers/${ANY_ID}` },
  { method: 'post', path: `/admin/sellers/${ANY_ID}/probe` },
];

describe('SellersController auth (real JwtAuthGuard + RolesGuard)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let jwt: JwtService;
  let adminToken: string;
  let userToken: string;

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        PassportModule,
        JwtModule.register({
          secret: process.env.JWT_ACCESS_SECRET,
          signOptions: { expiresIn: '15m' },
        }),
      ],
      controllers: [SellersController],
      providers: [
        PrismaService,
        UsersService,
        SellersService,
        JwtStrategy,
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();

    prisma = moduleRef.get(PrismaService);
    jwt = moduleRef.get(JwtService);

    await resetDb(prisma);
    const admin = await prisma.user.create({
      data: {
        email: 'admin@test.io',
        passwordHash: 'x',
        displayName: 'Admin',
        role: 'ADMIN',
      },
    });
    const user = await prisma.user.create({
      data: {
        email: 'user@test.io',
        passwordHash: 'x',
        displayName: 'User',
        role: 'USER',
      },
    });
    const sign = (u: typeof admin) =>
      jwt.sign({
        id: u.id,
        email: u.email,
        displayName: u.displayName,
        role: u.role,
        status: u.status,
      });
    adminToken = sign(admin);
    userToken = sign(user);
  });

  afterAll(async () => {
    await resetDb(prisma);
    await app.close();
  });

  it.each(routes)(
    'no token -> 401 on $method $path',
    async ({ method, path }) => {
      await request(app.getHttpServer())[method](path).expect(401);
    },
  );

  it.each(routes)(
    'USER token -> 403 on $method $path',
    async ({ method, path }) => {
      await request(app.getHttpServer())
        [method](path)
        .set('Authorization', `Bearer ${userToken}`)
        .expect(403);
    },
  );

  it('ADMIN token passes the guards (GET list -> 200)', async () => {
    await request(app.getHttpServer())
      .get('/admin/sellers')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
  });
});
