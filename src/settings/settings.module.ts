import { Body, Controller, Get, Global, Injectable, Module, Put } from '@nestjs/common';
import { NegativeStockPolicy, Settings } from '@prisma/client';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AuthUser, CurrentUser, RequirePermissions } from '../auth/auth.decorators';
import { ZodPipe } from '../common/zod';
import { PrismaService, Tx } from '../prisma/prisma.service';

export const DEFAULT_SETTINGS = {
  storeName: 'Mimo Shake',
  negativeStockPolicy: 'HOLD_FOR_REVIEW' as NegativeStockPolicy,
  discountApprovalPercent: 10,
  offlineSessionHours: 72,
};

const settingsSchema = z.object({
  storeName: z.string().trim().min(1).max(80).optional(),
  negativeStockPolicy: z.nativeEnum(NegativeStockPolicy).optional(),
  discountApprovalPercent: z.number().int().min(0).max(100).optional(),
  offlineSessionHours: z.number().int().min(1).max(24 * 30).optional(),
});

export function toSettingsDto(s: Settings) {
  return {
    storeName: s.storeName,
    negativeStockPolicy: s.negativeStockPolicy,
    discountApprovalPercent: s.discountApprovalPercent,
    offlineSessionHours: s.offlineSessionHours,
  };
}

@Injectable()
export class SettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async get(tx?: Tx): Promise<Settings> {
    const db = tx ?? this.prisma;
    return db.settings.upsert({ where: { id: 1 }, create: { id: 1, ...DEFAULT_SETTINGS }, update: {} });
  }

  async update(input: z.infer<typeof settingsSchema>, actor: AuthUser) {
    const before = await this.get();
    const after = await this.prisma.settings.update({ where: { id: 1 }, data: { ...input, version: { increment: 1 } } });
    await this.audit.log({
      userId: actor.id,
      deviceId: actor.deviceId,
      action: 'settings.update',
      entity: 'settings',
      entityId: '1',
      before: toSettingsDto(before),
      after: toSettingsDto(after),
      ip: actor.ip,
    });
    return toSettingsDto(after);
  }
}

@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  async get() {
    return toSettingsDto(await this.settings.get());
  }

  @Put()
  @RequirePermissions('settings.manage')
  update(@Body(new ZodPipe(settingsSchema)) body: z.infer<typeof settingsSchema>, @CurrentUser() actor: AuthUser) {
    return this.settings.update(body, actor);
  }
}

@Global()
@Module({ controllers: [SettingsController], providers: [SettingsService], exports: [SettingsService] })
export class SettingsModule {}
