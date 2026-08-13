import { createZodDto } from 'nestjs-zod';
import { createSellerSchema } from '@eshop/shared';

export { createSellerSchema, type CreateSellerInput } from '@eshop/shared';

export class CreateSellerDto extends createZodDto(createSellerSchema) {}
