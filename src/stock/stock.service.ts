import { Injectable } from '@nestjs/common';
import { StockMovement } from '@prisma/client';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { badRequest, conflict, notFound } from '../common/errors';
import { PrismaService, Tx } from '../prisma/prisma.service';

export const manualMovementSchema = z.object({
  id: z.string().uuid(),
  productId: z.string().uuid(),
  type: z.enum(['MANUAL_IN', 'LOSS', 'COUNT_ADJUST']),
  quantity: z.number().int().min(0).max(1_000_000_000),
  reason: z.string().trim().max(300).optional().nullable(),
  unitCostCents: z.number().int().min(0).max(1_000_000_000).optional().nullable(),
});
export type ManualMovementInput = z.infer<typeof manualMovementSchema>;

const AVG_WINDOW_DAYS = 28;

export function toMovementDto(m: StockMovement, userName: string | null) {
  return {
    id: m.id,
    productId: m.productId,
    type: m.type,
    quantity: m.quantity,
    status: m.status,
    reason: m.reason,
    userName,
    createdAt: m.createdAt.toISOString(),
    reference: m.reference,
  };
}

@Injectable()
export class StockService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Trava (FOR UPDATE) e devolve o saldo aplicado do produto, criando a linha se necessário. */
  async lockBalance(tx: Tx, productId: string): Promise<number> {
    await tx.$executeRaw`INSERT INTO stock_balances (product_id, quantity, updated_at) VALUES (${productId}::uuid, 0, now()) ON CONFLICT (product_id) DO NOTHING`;
    const rows = await tx.$queryRaw<{ quantity: number }[]>`SELECT quantity FROM stock_balances WHERE product_id = ${productId}::uuid FOR UPDATE`;
    return Number(rows[0]?.quantity ?? 0);
  }

  /** Aplica um delta à projeção de saldo (mesma transação do movimento). */
  async applyDelta(tx: Tx, productId: string, delta: number): Promise<void> {
    if (delta === 0) {
      await this.lockBalance(tx, productId);
      return;
    }
    await tx.stockBalance.upsert({
      where: { productId },
      create: { productId, quantity: delta },
      update: { quantity: { increment: delta } },
    });
  }

  /** Movimento manual (MANUAL_IN, LOSS, COUNT_ADJUST). Idempotente pelo id. */
  async createManualMovement(
    tx: Tx,
    input: ManualMovementInput,
    actor: { userId: string; deviceId: string | null; ip?: string | null },
  ): Promise<{ movement: StockMovement; duplicate: boolean }> {
    const existing = await tx.stockMovement.findUnique({ where: { id: input.id } });
    if (existing) {
      if (existing.productId !== input.productId) throw conflict('Identificador de movimento já usado.', 'DUPLICATE');
      return { movement: existing, duplicate: true };
    }
    const product = await tx.product.findUnique({ where: { id: input.productId } });
    if (!product) throw notFound('Produto não encontrado.');
    if (product.kind === 'SELLABLE' && !product.trackStock) {
      throw badRequest('Este produto não controla estoque.', 'NOT_STOCKED');
    }
    const current = await this.lockBalance(tx, product.id);
    let delta: number;
    if (input.type === 'MANUAL_IN') {
      if (input.quantity <= 0) throw badRequest('Quantidade deve ser maior que zero.');
      delta = input.quantity;
    } else if (input.type === 'LOSS') {
      if (input.quantity <= 0) throw badRequest('Quantidade deve ser maior que zero.');
      delta = -input.quantity;
    } else {
      delta = input.quantity - current; // contagem absoluta → grava a diferença
    }
    const movement = await tx.stockMovement.create({
      data: {
        id: input.id,
        productId: product.id,
        type: input.type,
        quantity: delta,
        status: 'APPLIED',
        reason: input.reason ?? null,
        unitCostCents: input.unitCostCents ?? null,
        userId: actor.userId,
        deviceId: actor.deviceId,
        reference: input.type === 'COUNT_ADJUST' ? `Contagem: ${input.quantity}` : null,
        appliedAt: new Date(),
      },
    });
    await this.applyDelta(tx, product.id, delta);
    await this.audit.log(
      {
        userId: actor.userId,
        deviceId: actor.deviceId,
        action: `stock.${input.type.toLowerCase()}`,
        entity: 'product',
        entityId: product.id,
        before: { quantity: current },
        after: { quantity: current + delta, delta, reason: input.reason ?? null },
        ip: actor.ip ?? null,
      },
      tx,
    );
    return { movement, duplicate: false };
  }

  async list() {
    const since = new Date(Date.now() - AVG_WINDOW_DAYS * 86_400_000);
    const [products, usage, sellables] = await Promise.all([
      this.prisma.product.findMany({
        where: { active: true, OR: [{ kind: 'SUPPLY' }, { trackStock: true }] },
        include: { balance: true, category: true },
        orderBy: [{ sort: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.stockMovement.groupBy({
        by: ['productId'],
        where: { type: 'SALE_OUT', createdAt: { gte: since } },
        _sum: { quantity: true },
      }),
      this.prisma.product.findMany({
        where: { kind: 'SELLABLE', active: true },
        select: { name: true, weightSupplyId: true, recipe: { select: { supplyId: true } }, flavors: { select: { baseSupplyId: true } } },
      }),
    ]);
    const usageMap = new Map(usage.map((u) => [u.productId, -(u._sum.quantity ?? 0)]));
    const usedIn = new Map<string, Set<string>>();
    const add = (supplyId: string | null, name: string) => {
      if (!supplyId) return;
      if (!usedIn.has(supplyId)) usedIn.set(supplyId, new Set());
      usedIn.get(supplyId)!.add(name);
    };
    for (const s of sellables) {
      add(s.weightSupplyId, s.name);
      s.recipe.forEach((r) => add(r.supplyId, s.name));
      if (s.recipe.some((r) => r.supplyId === null)) s.flavors.forEach((f) => add(f.baseSupplyId, s.name));
    }
    return products.map((p) => ({
      productId: p.id,
      name: p.name,
      unit: p.unit,
      quantity: p.balance?.quantity ?? 0,
      minStock: p.minStock,
      avgDailyUse: Math.round(((usageMap.get(p.id) ?? 0) / AVG_WINDOW_DAYS) * 10) / 10,
      categoryName: p.category?.name ?? null,
      usedIn: [...(usedIn.get(p.id) ?? [])].sort(),
    }));
  }

  async movements(productId: string, limit: number) {
    const product = await this.prisma.product.findUnique({ where: { id: productId }, select: { id: true } });
    if (!product) throw notFound('Produto não encontrado.');
    const movements = await this.prisma.stockMovement.findMany({
      where: { productId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    const userIds = [...new Set(movements.map((m) => m.userId).filter((x): x is string => !!x))];
    const users = await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } });
    const names = new Map(users.map((u) => [u.id, u.name]));
    return movements.map((m) => toMovementDto(m, m.userId ? names.get(m.userId) ?? null : null));
  }
}
