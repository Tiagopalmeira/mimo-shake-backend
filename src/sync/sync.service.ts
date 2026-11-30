import { HttpException, Injectable, Logger } from '@nestjs/common';
import { Prisma, User } from '@prisma/client';
import { z, ZodTypeAny } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.decorators';
import { toDeviceDto } from '../auth/auth.service';
import { CashService, cashClosePayload, cashMovementPayload, cashOpenPayload, toSessionDto } from '../cash/cash.service';
import { toCategoryDto } from '../catalog/catalog.module';
import { PRODUCT_INCLUDE, toProductDto } from '../catalog/product.mapper';
import { forbidden, notFound, OpRejection } from '../common/errors';
import { hasPermission, Permission, permissionsOf } from '../common/permissions';
import { zodToError } from '../common/zod';
import { isUniqueViolation, PrismaService, Tx } from '../prisma/prisma.service';
import { saleCancelPayload, saleCreatePayload, SalesService } from '../sales/sales.service';
import { SettingsService, toSettingsDto } from '../settings/settings.module';
import { manualMovementSchema, StockService } from '../stock/stock.service';
import { OpContext, OpOutcome } from './op-context';

export const OP_TYPES = ['cash.open', 'cash.movement', 'cash.close', 'sale.create', 'sale.cancel', 'stock.movement'] as const;
type OpType = (typeof OP_TYPES)[number];

const envelopeSchema = z.object({
  opId: z.string().trim().min(1).max(100),
  type: z.enum(OP_TYPES),
  createdAt: z.string().datetime({ offset: true }),
  userId: z.string().uuid(),
  payload: z.record(z.unknown()),
});

export const pushSchema = z.object({
  deviceId: z.string().uuid(),
  operations: z.array(z.unknown()).max(200),
});

const stockOpPayload = z.object({
  movementId: z.string().uuid(),
  productId: z.string().uuid(),
  type: z.enum(['MANUAL_IN', 'LOSS', 'COUNT_ADJUST']),
  quantity: z.number().int().min(0).max(1_000_000_000),
  reason: z.string().trim().max(300).nullable().optional(),
});

export interface OpResult {
  opId: string;
  status: 'ACCEPTED' | 'REJECTED' | 'CONFLICT';
  duplicate?: boolean;
  error?: string;
  code?: string;
  data?: Record<string, unknown>;
}

interface Handler {
  permission: Permission | null;
  schema: ZodTypeAny;
  run: (tx: Tx, ctx: OpContext, payload: any) => Promise<OpOutcome>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const MAX_FUTURE_SKEW_MS = 5 * 60_000;

@Injectable()
export class SyncService {
  private readonly logger = new Logger('Sync');
  private readonly handlers: Record<OpType, Handler>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly cash: CashService,
    private readonly sales: SalesService,
    private readonly stock: StockService,
    private readonly audit: AuditService,
  ) {
    this.handlers = {
      'cash.open': { permission: 'cash.open', schema: cashOpenPayload, run: (tx, c, p) => this.cash.opOpen(tx, c, p) },
      'cash.movement': { permission: 'cash.movement', schema: cashMovementPayload, run: (tx, c, p) => this.cash.opMovement(tx, c, p) },
      'cash.close': { permission: 'cash.close', schema: cashClosePayload, run: (tx, c, p) => this.cash.opClose(tx, c, p) },
      'sale.create': { permission: 'sale.create', schema: saleCreatePayload, run: (tx, c, p) => this.sales.opCreate(tx, c, p) },
      // a permissão de cancelamento é conferida no aprovador
      'sale.cancel': { permission: null, schema: saleCancelPayload, run: (tx, c, p) => this.sales.opCancel(tx, c, p) },
      'stock.movement': {
        permission: 'stock.manage',
        schema: stockOpPayload,
        run: async (tx, c, p: z.infer<typeof stockOpPayload>) => {
          const input = manualMovementSchema.parse({ id: p.movementId, productId: p.productId, type: p.type, quantity: p.quantity, reason: p.reason });
          const { movement } = await this.stock.createManualMovement(tx, input, { userId: c.user.id, deviceId: c.deviceId });
          return { status: 'ACCEPTED', data: { movementId: movement.id, quantity: movement.quantity } };
        },
      },
    };
  }

  // ------------------------------------------------------------------ push

  async push(body: z.infer<typeof pushSchema>, caller: AuthUser): Promise<{ results: OpResult[] }> {
    if (caller.deviceId && caller.deviceId !== body.deviceId) {
      throw forbidden('O dispositivo informado não corresponde à sessão.', 'DEVICE_MISMATCH');
    }
    const device = await this.prisma.device.findUnique({ where: { id: body.deviceId } });
    if (!device) throw notFound('Dispositivo não encontrado.', 'DEVICE_NOT_FOUND');
    if (device.status === 'REVOKED') throw forbidden('Este dispositivo foi revogado.', 'DEVICE_REVOKED');

    const results: OpResult[] = [];
    for (const raw of body.operations) {
      results.push(await this.processOne(raw, device.id, device.code));
    }
    await this.prisma.device.update({ where: { id: device.id }, data: { lastPushAt: new Date(), lastSeenAt: new Date() } });
    return { results };
  }

  private async processOne(raw: unknown, deviceId: string, deviceCode: string): Promise<OpResult> {
    const env = envelopeSchema.safeParse(raw);
    const rawOpId =
      typeof raw === 'object' && raw !== null && typeof (raw as { opId?: unknown }).opId === 'string'
        ? String((raw as { opId: string }).opId).slice(0, 100)
        : '';
    if (!env.success) {
      const error = zodToError(env.error).message;
      if (!rawOpId) return { opId: rawOpId, status: 'REJECTED', error, code: 'VALIDATION_ERROR' };
      return this.storeRejection(rawOpId, deviceId, null, String((raw as { type?: unknown }).type ?? 'unknown'), null, {
        opId: rawOpId,
        status: 'REJECTED',
        error,
        code: 'VALIDATION_ERROR',
      });
    }
    const op = env.data;

    const stored = await this.prisma.syncOperation.findUnique({ where: { opId: op.opId } });
    if (stored) return { ...(stored.result as unknown as OpResult), duplicate: true };

    const clientCreatedAt = new Date(op.createdAt);
    const reject = (error: string, code: string) =>
      this.storeRejection(op.opId, deviceId, op.userId, op.type, clientCreatedAt, { opId: op.opId, status: 'REJECTED', error, code });

    const user = await this.prisma.user.findUnique({ where: { id: op.userId } });
    if (!user || !user.active) return reject('Usuário da operação inexistente ou inativo.', 'USER_INVALID');
    const handler = this.handlers[op.type];
    if (handler.permission && !hasPermission(user.role, handler.permission)) {
      return reject('O usuário não tem permissão para esta operação.', 'FORBIDDEN');
    }
    const payload = handler.schema.safeParse(op.payload);
    if (!payload.success) return reject(zodToError(payload.error).message, 'VALIDATION_ERROR');

    const now = Date.now();
    const occurredAt = new Date(Math.min(clientCreatedAt.getTime(), now + MAX_FUTURE_SKEW_MS));
    const ctx: OpContext = { opId: op.opId, type: op.type, occurredAt, user: user as User, deviceId, deviceCode };

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // 1º passo: reserva o opId (chave única = idempotência, inclusive sob concorrência)
          await tx.syncOperation.create({
            data: { opId: op.opId, deviceId, userId: user.id, type: op.type, status: 'ACCEPTED', result: {}, clientCreatedAt },
          });
          const outcome = await handler.run(tx, ctx, payload.data);
          const result: OpResult = { opId: op.opId, ...outcome };
          await tx.syncOperation.update({
            where: { opId: op.opId },
            data: { status: result.status, result: result as unknown as Prisma.InputJsonValue },
          });
          return result;
        },
        { timeout: 30_000, maxWait: 10_000 },
      );
    } catch (e) {
      if (isUniqueViolation(e, 'op_id')) return this.readDuplicate(op.opId);
      if (e instanceof OpRejection) {
        return this.storeRejection(op.opId, deviceId, user.id, op.type, clientCreatedAt, {
          opId: op.opId,
          status: e.status,
          error: e.message,
          ...(e.code ? { code: e.code } : {}),
        });
      }
      if (e instanceof HttpException && e.getStatus() < 500) {
        const r = e.getResponse() as { message?: unknown; code?: unknown };
        return this.storeRejection(op.opId, deviceId, user.id, op.type, clientCreatedAt, {
          opId: op.opId,
          status: 'REJECTED',
          error: typeof r.message === 'string' ? r.message : 'Operação rejeitada.',
          ...(typeof r.code === 'string' ? { code: r.code } : {}),
        });
      }
      if (e instanceof z.ZodError) {
        return this.storeRejection(op.opId, deviceId, user.id, op.type, clientCreatedAt, {
          opId: op.opId,
          status: 'REJECTED',
          error: zodToError(e).message,
          code: 'VALIDATION_ERROR',
        });
      }
      // Erro inesperado (ex.: banco indisponível): não grava resultado, para que o reenvio seja processado.
      this.logger.error(`Falha ao processar operação ${op.opId}: ${e instanceof Error ? e.stack : String(e)}`);
      throw e;
    }
  }

  private async storeRejection(
    opId: string,
    deviceId: string,
    userId: string | null,
    type: string,
    clientCreatedAt: Date | null,
    result: OpResult,
  ): Promise<OpResult> {
    try {
      await this.prisma.syncOperation.create({
        data: {
          opId,
          deviceId,
          userId,
          type: type.slice(0, 60),
          status: result.status,
          result: result as unknown as Prisma.InputJsonValue,
          clientCreatedAt: clientCreatedAt && !Number.isNaN(clientCreatedAt.getTime()) ? clientCreatedAt : null,
        },
      });
      return result;
    } catch (e) {
      if (isUniqueViolation(e)) return this.readDuplicate(opId);
      throw e;
    }
  }

  private async readDuplicate(opId: string): Promise<OpResult> {
    const stored = await this.prisma.syncOperation.findUniqueOrThrow({ where: { opId } });
    return { ...(stored.result as unknown as OpResult), duplicate: true };
  }

  // ------------------------------------------------------------------ pull

  async pull(caller: AuthUser) {
    const [settings, categories, products, users, openSession] = await Promise.all([
      this.settings.get(),
      this.prisma.category.findMany({ orderBy: [{ sort: 'asc' }, { name: 'asc' }] }),
      this.prisma.product.findMany({ include: PRODUCT_INCLUDE, orderBy: [{ sort: 'asc' }, { name: 'asc' }] }),
      this.prisma.user.findMany({ where: { active: true }, orderBy: { name: 'asc' } }),
      caller.deviceId
        ? this.prisma.cashSession.findFirst({
            where: { deviceId: caller.deviceId, status: 'OPEN' },
            include: { device: true },
            orderBy: { openedAt: 'desc' },
          })
        : Promise.resolve(null),
    ]);

    // Ativos + inativos referenciados por produtos ativos (insumos de ficha técnica, peso ou sabor).
    const active = products.filter((p) => p.active);
    const referenced = new Set<string>();
    for (const p of active) {
      if (p.weightSupplyId) referenced.add(p.weightSupplyId);
      p.recipe.forEach((r) => r.supplyId && referenced.add(r.supplyId));
      p.flavors.forEach((f) => f.baseSupplyId && referenced.add(f.baseSupplyId));
    }
    const visible = products.filter((p) => p.active || referenced.has(p.id));

    let openSessionDto = null;
    if (openSession) {
      const opener = users.find((u) => u.id === openSession.openedById) ??
        (await this.prisma.user.findUnique({ where: { id: openSession.openedById } }));
      openSessionDto = toSessionDto(openSession, opener?.name ?? null);
    }

    return {
      serverTime: new Date().toISOString(),
      settings: toSettingsDto(settings),
      categories: categories.map(toCategoryDto),
      products: visible.map(toProductDto),
      approvers: users.map((u) => ({
        userId: u.id,
        name: u.name,
        role: u.role,
        permissions: permissionsOf(u.role),
        pin: u.pinHash && u.pinSalt && u.pinIterations ? { salt: u.pinSalt, hash: u.pinHash, iterations: u.pinIterations } : null,
      })),
      openSession: openSessionDto,
    };
  }

  // ------------------------------------------------------------------ dispositivos

  async devices() {
    const devices = await this.prisma.device.findMany({ orderBy: { code: 'asc' } });
    return devices.map((d) => ({ ...toDeviceDto(d), lastPushAt: d.lastPushAt ? d.lastPushAt.toISOString() : null }));
  }

  async setDeviceStatus(id: string, status: 'ACTIVE' | 'REVOKED', actor: AuthUser) {
    const before = await this.prisma.device.findUnique({ where: { id } });
    if (!before) throw notFound('Dispositivo não encontrado.');
    const updated = await this.prisma.$transaction(async (tx) => {
      const d = await tx.device.update({
        where: { id },
        data: { status, revokedAt: status === 'REVOKED' ? new Date() : null },
      });
      if (status === 'REVOKED') {
        await tx.refreshToken.updateMany({ where: { deviceId: id, revokedAt: null }, data: { revokedAt: new Date() } });
      }
      return d;
    });
    await this.audit.log({
      userId: actor.id,
      deviceId: actor.deviceId,
      action: status === 'REVOKED' ? 'device.revoke' : 'device.activate',
      entity: 'device',
      entityId: id,
      before: { status: before.status },
      after: { status },
      ip: actor.ip,
    });
    return { ...toDeviceDto(updated), lastPushAt: updated.lastPushAt ? updated.lastPushAt.toISOString() : null };
  }
}
