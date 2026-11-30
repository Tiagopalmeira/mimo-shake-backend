import { Body, Controller, Get, HttpCode, Injectable, Module, Param, Post, Query } from '@nestjs/common';
import { ConflictStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AuthUser, CurrentUser, RequirePermissions } from '../auth/auth.decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import { UuidPipe, ZodPipe } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';
import { StockModule } from '../stock/stock.module';
import { StockService } from '../stock/stock.service';
import { CONFLICT_OPTIONS } from './conflict.factory';

const listQuery = z.object({ status: z.nativeEnum(ConflictStatus).optional() });
const resolveSchema = z.object({
  option: z.string().trim().min(1).max(40),
  quantity: z.number().int().min(1).max(1_000_000_000).optional().nullable(),
  note: z.string().trim().max(500).optional().nullable(),
});

@Injectable()
export class ConflictsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stock: StockService,
    private readonly audit: AuditService,
  ) {}

  async list(status?: ConflictStatus, id?: string) {
    const rows = await this.prisma.conflict.findMany({
      where: { ...(status ? { status } : {}), ...(id ? { id } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    const userIds = [...new Set(rows.map((r) => r.userId).filter((x): x is string => !!x))];
    const deviceIds = [...new Set(rows.map((r) => r.deviceId).filter((x): x is string => !!x))];
    const [users, devices] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }),
      this.prisma.device.findMany({ where: { id: { in: deviceIds } }, select: { id: true, code: true } }),
    ]);
    const uName = new Map(users.map((u) => [u.id, u.name]));
    const dCode = new Map(devices.map((d) => [d.id, d.code]));
    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      status: r.status,
      title: r.title,
      description: r.description,
      data: r.data,
      deviceCode: r.deviceId ? dCode.get(r.deviceId) ?? null : null,
      userName: r.userId ? uName.get(r.userId) ?? null : null,
      createdAt: r.createdAt.toISOString(),
      options: r.status === 'OPEN' ? CONFLICT_OPTIONS[r.type] : [],
      resolution: r.resolution,
      note: r.note,
      resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
    }));
  }

  async resolve(id: string, input: z.infer<typeof resolveSchema>, actor: AuthUser) {
    const c = await this.prisma.conflict.findUnique({ where: { id } });
    if (!c) throw notFound('Conflito não encontrado.');
    if (c.status !== 'OPEN') throw conflict('Este conflito já foi resolvido.', 'CONFLICT_RESOLVED');
    if (!CONFLICT_OPTIONS[c.type].some((o) => o.key === input.option)) throw badRequest('Opção de resolução inválida para este conflito.', 'INVALID_OPTION');
    if (input.option === 'ADD_ENTRY' && !input.quantity) throw badRequest('Informe a quantidade da entrada.', 'QUANTITY_REQUIRED');

    const result = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.conflict.updateMany({
        where: { id, status: 'OPEN' },
        data: { status: 'RESOLVED', resolution: input.option, note: input.note ?? null, resolvedById: actor.id, resolvedAt: new Date() },
      });
      if (claimed.count === 0) throw conflict('Este conflito já foi resolvido.', 'CONFLICT_RESOLVED');
      const extra: Record<string, unknown> = {};

      if (c.type === 'NEGATIVE_STOCK' && c.movementId) {
        const m = await tx.stockMovement.findUnique({ where: { id: c.movementId } });
        if (!m) throw notFound('Movimento de estoque não encontrado.');
        if (input.option === 'ADD_ENTRY') {
          const entry = await this.stock.createManualMovement(
            tx,
            {
              id: randomUUID(),
              productId: m.productId,
              type: 'MANUAL_IN',
              quantity: input.quantity!,
              reason: input.note || 'Entrada lançada na resolução de conflito',
            },
            { userId: actor.id, deviceId: actor.deviceId, ip: actor.ip },
          );
          extra.entryMovementId = entry.movement.id;
        }
        if (m.status === 'PENDING_REVIEW') {
          await this.stock.lockBalance(tx, m.productId);
          await tx.stockMovement.update({ where: { id: m.id }, data: { status: 'APPLIED', appliedAt: new Date() } });
          await this.stock.applyDelta(tx, m.productId, m.quantity);
          extra.appliedMovementId = m.id;
        }
        const bal = await tx.stockBalance.findUnique({ where: { productId: m.productId } });
        extra.balanceAfter = bal?.quantity ?? 0;
      }

      if (c.type === 'DISCOUNT_WITHOUT_APPROVAL' && c.saleId) {
        await tx.sale.update({
          where: { id: c.saleId },
          data: {
            discountReview: input.option === 'APPROVE' ? 'APPROVED' : 'REJECTED',
            ...(input.option === 'APPROVE' ? { discountApproverId: actor.id } : {}),
          },
        });
      }

      await this.audit.log(
        {
          userId: actor.id,
          deviceId: actor.deviceId,
          action: 'conflict.resolve',
          entity: 'conflict',
          entityId: id,
          before: { status: 'OPEN', type: c.type },
          after: { status: 'RESOLVED', option: input.option, quantity: input.quantity ?? null, note: input.note ?? null, ...extra },
          ip: actor.ip,
        },
        tx,
      );
      return extra;
    });

    const [dto] = await this.list(undefined, id);
    return { ...dto, result };
  }
}

@Controller('conflicts')
@RequirePermissions('sync.resolve')
export class ConflictsController {
  constructor(private readonly conflicts: ConflictsService) {}

  @Get()
  list(@Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.conflicts.list(q.status);
  }

  @Post(':id/resolve')
  @HttpCode(200)
  resolve(
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(resolveSchema)) body: z.infer<typeof resolveSchema>,
    @CurrentUser() actor: AuthUser,
  ) {
    return this.conflicts.resolve(id, body, actor);
  }
}

@Module({ imports: [StockModule], controllers: [ConflictsController], providers: [ConflictsService] })
export class ConflictsModule {}
