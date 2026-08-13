import { createZodDto } from 'nestjs-zod';
import { updateCartItemSchema } from '@eshop/shared';

export { updateCartItemSchema, type UpdateCartItemInput } from '@eshop/shared';

export class UpdateCartItemDto extends createZodDto(updateCartItemSchema) {}
