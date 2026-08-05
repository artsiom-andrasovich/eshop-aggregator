import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '@app/common';
import { CatalogService } from './catalog.service';
import { ListProductsDto } from './dto/list-products.dto';

@ApiTags('catalog')
@Controller()
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Public()
  @Get('products')
  @ApiOperation({ summary: 'List products (paginated, filterable, sortable)' })
  public listProducts(@Query() query: ListProductsDto) {
    return this.catalog.listProducts(query);
  }

  @Public()
  @Get('categories')
  @ApiOperation({ summary: 'Distinct category paths with product counts' })
  public listCategories() {
    return this.catalog.listCategories();
  }

  @Public()
  @Get('products/:id')
  @ApiOperation({
    summary: 'Product detail with all active offers, cheapest first',
  })
  public getProduct(@Param('id') id: string) {
    return this.catalog.getProduct(id);
  }
}
