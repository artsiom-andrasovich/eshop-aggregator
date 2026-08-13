import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseBoolPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '@app/common';
import { CreateSellerDto } from './dto/create-seller.dto';
import { UpdateSellerDto } from './dto/update-seller.dto';
import { SellersService } from './sellers.service';

@ApiTags('admin/sellers')
@ApiBearerAuth()
@Roles('ADMIN')
@Controller('admin/sellers')
export class SellersController {
  constructor(private readonly sellersService: SellersService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Register a seller' })
  public create(@Body() dto: CreateSellerDto) {
    return this.sellersService.create(dto);
  }

  @Get()
  @ApiOperation({ summary: 'List sellers with health summary' })
  public findAll() {
    return this.sellersService.findAll();
  }

  @Get(':id')
  @ApiOperation({ summary: 'Seller detail with last 10 sync runs' })
  public findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.sellersService.findOne(id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a seller (name / apiKey / enabled)' })
  public update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSellerDto,
  ) {
    return this.sellersService.update(id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Soft-delete a seller (hard delete with ?force=true)',
  })
  public async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('force', new ParseBoolPipe({ optional: true })) force?: boolean,
  ): Promise<void> {
    await this.sellersService.remove(id, force ?? false);
  }

  @Post(':id/probe')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Connectivity + contract probe' })
  public probe(@Param('id', ParseUUIDPipe) id: string) {
    return this.sellersService.probe(id);
  }
}
