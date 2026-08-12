import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@app/common';
import { CartService } from './cart.service';
import { AddCartItemDto } from './dto/add-cart-item.dto';
import { UpdateCartItemDto } from './dto/update-cart-item.dto';

/**
 * Per-user shopping cart. No @Public() opt-out — JwtAuthGuard protects it by
 * default. Every endpoint, mutations included, returns the full CartView, so
 * DELETE answers 200 with a body rather than 204 (see docs/adr/0004).
 */
@ApiTags('cart')
@ApiBearerAuth()
@Controller('cart')
export class CartController {
  constructor(private readonly cart: CartService) {}

  @Get()
  @ApiOperation({ summary: 'Get the current cart with live prices and totals' })
  public getCart(@CurrentUser('id') userId: string) {
    return this.cart.getCart(userId);
  }

  // 200, not the POST default 201: a duplicate add merges into the existing
  // line rather than creating a new resource.
  @Post('items')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Add an offer to the cart (merges duplicate lines)',
  })
  public addItem(
    @CurrentUser('id') userId: string,
    @Body() dto: AddCartItemDto,
  ) {
    return this.cart.addItem(userId, dto);
  }

  @Patch('items/:id')
  @ApiOperation({ summary: 'Change the quantity of a cart line' })
  public updateItem(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) itemId: string,
    @Body() dto: UpdateCartItemDto,
  ) {
    return this.cart.updateItem(userId, itemId, dto);
  }

  @Delete('items/:id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove a line from the cart' })
  public removeItem(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) itemId: string,
  ) {
    return this.cart.removeItem(userId, itemId);
  }

  @Delete()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Empty the cart' })
  public clear(@CurrentUser('id') userId: string) {
    return this.cart.clear(userId);
  }
}
