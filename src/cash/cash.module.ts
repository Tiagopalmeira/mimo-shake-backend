import { Controller, Get, Module, Param, Query } from '@nestjs/common';
import { CashSessionStatus } from '@prisma/client';
import { z } from 'zod';
import { AuthUser, CurrentUser, RequireAnyPermission } from '../auth/auth.decorators';
import { UuidPipe, ZodPipe, zLimit } from '../common/zod';
import { CashService } from './cash.service';

const listQuery = z.object({ status: z.nativeEnum(CashSessionStatus).optional(), limit: zLimit(20, 200) });

@Controller('cash/sessions')
@RequireAnyPermission('cash.open', 'reports.view')
export class CashController {
  constructor(private readonly cash: CashService) {}

  @Get()
  list(@Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.cash.list(q.status, q.limit);
  }

  @Get(':id/summary')
  summary(@Param('id', new UuidPipe()) id: string, @CurrentUser() user: AuthUser) {
    return this.cash.summary(id, user);
  }
}

@Module({ controllers: [CashController], providers: [CashService], exports: [CashService] })
export class CashModule {}
