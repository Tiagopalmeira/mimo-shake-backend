import { Controller, Get, Global, Module, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermissions } from '../auth/auth.decorators';
import { ZodPipe, zLimit } from '../common/zod';
import { AuditService } from './audit.service';

const listQuery = z.object({ limit: zLimit(100, 500), entity: z.string().trim().max(60).optional() });

@Controller('audit')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  @RequirePermissions('users.manage')
  list(@Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.audit.list(q.limit, q.entity || undefined);
  }
}

@Global()
@Module({ controllers: [AuditController], providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
