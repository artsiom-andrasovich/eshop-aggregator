import { createZodDto } from 'nestjs-zod';
import { addCartItemSchema } from '@eshop/shared';

export { addCartItemSchema, type AddCartItemInput } from '@eshop/shared';

export class AddCartItemDto extends createZodDto(addCartItemSchema) {}
