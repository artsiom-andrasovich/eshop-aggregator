import { createZodDto } from 'nestjs-zod';
import { listProductsSchema } from '@eshop/shared';

export {
  PRODUCT_SORTS,
  type ProductSort,
  listProductsSchema,
  type ListProductsQuery,
} from '@eshop/shared';

export class ListProductsDto extends createZodDto(listProductsSchema) {}
