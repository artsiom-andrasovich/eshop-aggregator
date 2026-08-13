import { Module } from '@nestjs/common';
import { CartController } from './cart.controller';
import { CartService } from './cart.service';

/**
 * Authenticated, per-user shopping cart API.
 * PrismaModule is @Global, so no explicit import is required here.
 * CartService is exported because checkout (Epic 10) reads the cart through it.
 */
@Module({
  controllers: [CartController],
  providers: [CartService],
  exports: [CartService],
})
export class CartModule {}
