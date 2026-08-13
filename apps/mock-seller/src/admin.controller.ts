import { BadRequestException, Body, Controller, Get, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { FAIL_MODES, FailModeService } from './fail-mode';

const SetModeSchema = z.object({ mode: z.enum(FAIL_MODES) });

/**
 * Unauthenticated runtime switch for the fault mode. Intentionally has no auth
 * — this is a test double, not a real service.
 */
@ApiTags('admin')
@Controller('admin/fail-mode')
export class AdminController {
  constructor(private readonly failMode: FailModeService) {}

  @Get()
  get() {
    return {
      mode: this.failMode.getMode(),
      flakyFailures: this.failMode.getFlakyFailures(),
    };
  }

  @Post()
  set(@Body() body: unknown) {
    const parsed = SetModeSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        `mode must be one of: ${FAIL_MODES.join(', ')}`,
      );
    }
    this.failMode.setMode(parsed.data.mode);
    return { mode: this.failMode.getMode() };
  }
}
