import { Test, TestingModule } from '@nestjs/testing';
import type { CartView } from '@eshop/shared';
import { CartController } from './cart.controller';
import { CartService } from './cart.service';
import type { AddCartItemInput } from './dto/add-cart-item.dto';
import type { UpdateCartItemInput } from './dto/update-cart-item.dto';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';
const OFFER_ID = '33333333-3333-4333-8333-333333333333';

const emptyCart: CartView = {
  items: [],
  currency: null,
  totalMinorCents: 0,
  itemCount: 0,
  unitCount: 0,
  hasIssues: false,
};

describe('CartController', () => {
  let controller: CartController;
  let cartService: jest.Mocked<
    Pick<
      CartService,
      'getCart' | 'addItem' | 'updateItem' | 'removeItem' | 'clear'
    >
  >;

  beforeEach(async () => {
    cartService = {
      getCart: jest.fn(),
      addItem: jest.fn(),
      updateItem: jest.fn(),
      removeItem: jest.fn(),
      clear: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [CartController],
      providers: [{ provide: CartService, useValue: cartService }],
    }).compile();

    controller = module.get(CartController);
  });

  it('getCart delegates with the current user id and returns the view verbatim', async () => {
    cartService.getCart.mockResolvedValue(emptyCart);

    const result = await controller.getCart(USER_ID);

    expect(cartService.getCart).toHaveBeenCalledWith(USER_ID);
    expect(result).toBe(emptyCart);
  });

  it('addItem forwards the validated body untouched', async () => {
    const dto: AddCartItemInput = { offerId: OFFER_ID, quantity: 3 };
    cartService.addItem.mockResolvedValue(emptyCart);

    const result = await controller.addItem(USER_ID, dto);

    expect(cartService.addItem).toHaveBeenCalledWith(USER_ID, dto);
    expect(result).toBe(emptyCart);
  });

  it('updateItem forwards userId, itemId and body in that order', async () => {
    const dto: UpdateCartItemInput = { quantity: 5 };
    cartService.updateItem.mockResolvedValue(emptyCart);

    const result = await controller.updateItem(USER_ID, ITEM_ID, dto);

    expect(cartService.updateItem).toHaveBeenCalledWith(USER_ID, ITEM_ID, dto);
    expect(result).toBe(emptyCart);
  });

  it('removeItem delegates with userId and itemId', async () => {
    cartService.removeItem.mockResolvedValue(emptyCart);

    const result = await controller.removeItem(USER_ID, ITEM_ID);

    expect(cartService.removeItem).toHaveBeenCalledWith(USER_ID, ITEM_ID);
    expect(result).toBe(emptyCart);
  });

  it('clear delegates with the current user id', async () => {
    cartService.clear.mockResolvedValue(emptyCart);

    const result = await controller.clear(USER_ID);

    expect(cartService.clear).toHaveBeenCalledWith(USER_ID);
    expect(result).toBe(emptyCart);
  });

  it('returns the service result unchanged, including populated carts', async () => {
    const populated: CartView = {
      ...emptyCart,
      currency: 'PLN',
      totalMinorCents: 1000,
      itemCount: 1,
      unitCount: 2,
    };
    cartService.getCart.mockResolvedValue(populated);

    await expect(controller.getCart(USER_ID)).resolves.toBe(populated);
  });
});
