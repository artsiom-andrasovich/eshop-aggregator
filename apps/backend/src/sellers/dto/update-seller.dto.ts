import { createZodDto } from 'nestjs-zod';
import { updateSellerSchema } from '@eshop/shared';

export { updateSellerSchema, type UpdateSellerInput } from '@eshop/shared';

export class UpdateSellerDto extends createZodDto(updateSellerSchema) {}
