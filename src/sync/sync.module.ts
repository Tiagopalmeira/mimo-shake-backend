import { Body, Controller, Get, HttpCode, Module, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import { AuthUser, CurrentUser, RequirePermissions } from '../auth/auth.decorators';
import { CashModule } from '../cash/cash.module';
import { UuidPipe, ZodPipe } from '../common/zod';
import { config } from '../config';
import { SalesModule } from '../sales/sales.module';
import { StockModule } from '../stock/stock.module';
import { pushSchema, SyncService } from './sync.service';

const deviceStatusSchema = z.object({ status: z.enum(['ACTIVE', 'REVOKED']) });

@Controller('sync')
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  @Get('pull')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: config().syncRateLimit, ttl: 60_000 } })
  pull(@CurrentUser() user: AuthUser) {
    return this.sync.pull(user);
  }

  @Post('push')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: config().syncRateLimit, ttl: 60_000 } })
  push(@Body(new ZodPipe(pushSchema)) body: z.infer<typeof pushSchema>, @CurrentUser() user: AuthUser) {
    return this.sync.push(body, user);
  }

  @Get('devices')
  @RequirePermissions('sync.resolve')
  devices() {
    return this.sync.devices();
  }

  @Patch('devices/:id')
  @RequirePermissions('sync.resolve')
  setStatus(
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(deviceStatusSchema)) body: z.infer<typeof deviceStatusSchema>,
    @CurrentUser() user: AuthUser,
  ) {
    return this.sync.setDeviceStatus(id, body.status, user);
  }
}

@Module({
  imports: [CashModule, SalesModule, StockModule],
  controllers: [SyncController],
  providers: [SyncService],
})
export class SyncModule {}
