import { Body, Controller, Get, Module, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { AuthUser, CurrentUser, RequirePermissions } from '../auth/auth.decorators';
import { UuidPipe, ZodPipe, zLimit } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';
import { manualMovementSchema, ManualMovementInput, StockService, toMovementDto } from './stock.service';

const movementsQuery = z.object({ limit: zLimit(50, 500) });

@Controller('stock')
export class StockController {
  constructor(
    private readonly stock: StockService,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  @RequirePermissions('stock.view')
  list() {
    return this.stock.list();
  }

  @Get(':productId/movements')
  @RequirePermissions('stock.view')
  movements(@Param('productId', new UuidPipe()) productId: string, @Query(new ZodPipe(movementsQuery)) q: z.infer<typeof movementsQuery>) {
    return this.stock.movements(productId, q.limit);
  }

  @Post('movements')
  @RequirePermissions('stock.manage')
  async create(
    @Body(new ZodPipe(manualMovementSchema)) body: ManualMovementInput,
    @CurrentUser() actor: AuthUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { movement, duplicate } = await this.prisma.$transaction((tx) =>
      this.stock.createManualMovement(tx, body, { userId: actor.id, deviceId: actor.deviceId, ip: actor.ip }),
    );
    if (duplicate) res.status(200);
    return toMovementDto(movement, actor.name);
  }
}

@Module({ controllers: [StockController], providers: [StockService], exports: [StockService] })
export class StockModule {}
