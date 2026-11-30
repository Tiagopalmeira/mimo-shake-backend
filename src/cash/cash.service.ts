import { Injectable } from '@nestjs/common';
import { CashMovementType, CashSession, CashSessionStatus, Device } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.decorators';
import { notFound, OpRejection } from '../common/errors';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { OpContext, OpOutcome, resolveApprover } from '../sync/op-context';

const zCents = z.number().int().min(0).max(1_000_000_000);

export const cashOpenPayload = z.object({
  sessionId: z.string().uuid(),
  registerName: z.string().trim().min(1).max(60),
  openingCents: zCents,
});

export const cashMovementPayload = z.object({
  movementId: z.string().uuid(),
  sessionId: z.string().uuid(),
  type: z.enum(['SANGRIA', 'SUPRIMENTO']),
  amountCents: zCents.refine((v) => v > 0, 'valor deve ser maior que zero'),
  reason: z.string().trim().max(300).default(''),
  approverId: z.string().uuid().nullable().optional(),
});

export const cashClosePayload = z.object({
  sessionId: z.string().uuid(),
  countedCashCents: zCents,
  checks: z
    .object({ pix: zCents.optional(), debit: zCents.optional(), credit: zCents.optional() })
    .default({}),
  justification: z.string().trim().max(500).nullable().optional(),
  approverId: z.string().uuid().nullable().optional(),
});

/** Sinal de cada tipo de movimento no dinheiro esperado na gaveta. */
export const CASH_SIGN: Record<CashMovementType, number> = {
  OPENING: 1,
  SALE: 1,
  SUPRIMENTO: 1,
  SANGRIA: -1,
  REFUND: -1,
  PAYABLE_PAYMENT: -1,
};

type SessionWithDevice = CashSession & { device: Device };

@Injectable()
export class CashService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Dinheiro esperado = abertura + vendas em dinheiro (líquidas de troco) + suprimentos − sangrias − estornos − contas pagas com dinheiro do caixa. */
  async expectedCash(db: Tx | PrismaService, sessionId: string): Promise<number> {
    const groups = await db.cashMovement.groupBy({ by: ['type'], where: { sessionId }, _sum: { amountCents: true } });
    return groups.reduce((acc, g) => acc + CASH_SIGN[g.type] * (g._sum.amountCents ?? 0), 0);
  }

  async toSessionDtos(sessions: SessionWithDevice[]) {
    const ids = [...new Set(sessions.map((s) => s.openedById))];
    const users = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    const names = new Map(users.map((u) => [u.id, u.name]));
    return sessions.map((s) => toSessionDto(s, names.get(s.openedById) ?? null));
  }

  async list(status: CashSessionStatus | undefined, limit: number) {
    const sessions = await this.prisma.cashSession.findMany({
      where: status ? { status } : undefined,
      include: { device: true },
      orderBy: { openedAt: 'desc' },
      take: limit,
    });
    return this.toSessionDtos(sessions);
  }

  async summary(id: string, viewer: AuthUser) {
    const session = await this.prisma.cashSession.findUnique({ where: { id }, include: { device: true } });
    if (!session) throw notFound('Sessão de caixa não encontrada.');
    const [dto] = await this.toSessionDtos([session]);
    const sales = await this.prisma.sale.findMany({
      where: { sessionId: id, status: 'COMPLETED' },
      select: { discountCents: true, payments: { select: { method: true, amountCents: true } } },
    });
    const salesByMethod = { CASH: 0, PIX: 0, DEBIT: 0, CREDIT: 0 };
    let discountsCents = 0;
    let discountsCount = 0;
    for (const s of sales) {
      for (const p of s.payments) salesByMethod[p.method] += p.amountCents;
      if (s.discountCents > 0) {
        discountsCents += s.discountCents;
        discountsCount++;
      }
    }
    const movements = await this.prisma.cashMovement.findMany({
      where: { sessionId: id, type: { not: 'SALE' } },
      orderBy: { createdAt: 'asc' },
    });
    const userIds = [...new Set(movements.map((m) => m.userId).filter((x): x is string => !!x))];
    const users = await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } });
    const names = new Map(users.map((u) => [u.id, u.name]));

    let expectedCashCents: number | null;
    if (session.status === 'CLOSED') expectedCashCents = session.expectedCashCents;
    else if (viewer.permissions.includes('reports.view')) expectedCashCents = await this.expectedCash(this.prisma, id);
    else expectedCashCents = null; // contagem às cegas (CASHIER com caixa aberto)

    return {
      session: dto,
      salesCount: sales.length,
      salesByMethod,
      discountsCents,
      discountsCount,
      movements: movements.map((m) => ({
        id: m.id,
        type: m.type,
        amountCents: m.amountCents,
        reason: m.reason,
        userName: m.userId ? names.get(m.userId) ?? null : null,
        createdAt: m.createdAt.toISOString(),
      })),
      expectedCashCents,
    };
  }

  // ------------------------------------------------------------ operações de sync

  async opOpen(tx: Tx, ctx: OpContext, p: z.infer<typeof cashOpenPayload>): Promise<OpOutcome> {
    const existing = await tx.cashSession.findUnique({ where: { id: p.sessionId }, include: { device: true } });
    if (existing) {
      if (existing.deviceId !== ctx.deviceId) throw new OpRejection('Sessão de caixa já existe em outro dispositivo.', 'SESSION_EXISTS');
      return { status: 'ACCEPTED', data: { session: toSessionDto(existing, ctx.user.name) } };
    }
    const session = await tx.cashSession.create({
      data: {
        id: p.sessionId,
        registerName: p.registerName,
        deviceId: ctx.deviceId,
        openedById: ctx.user.id,
        openedAt: ctx.occurredAt,
        openingCents: p.openingCents,
        status: 'OPEN',
      },
      include: { device: true },
    });
    await tx.cashMovement.create({
      data: {
        id: randomUUID(),
        sessionId: session.id,
        type: 'OPENING',
        amountCents: p.openingCents,
        reason: 'Abertura de caixa',
        userId: ctx.user.id,
        createdAt: ctx.occurredAt,
      },
    });
    return { status: 'ACCEPTED', data: { session: toSessionDto(session, ctx.user.name) } };
  }

  async opMovement(tx: Tx, ctx: OpContext, p: z.infer<typeof cashMovementPayload>): Promise<OpOutcome> {
    const existing = await tx.cashMovement.findUnique({ where: { id: p.movementId } });
    if (existing) return { status: 'ACCEPTED', data: { movementId: existing.id } };
    const session = await tx.cashSession.findUnique({ where: { id: p.sessionId } });
    if (!session) throw new OpRejection('Sessão de caixa não encontrada.', 'SESSION_NOT_FOUND');
    if (session.status !== 'OPEN') throw new OpRejection('A sessão de caixa já está fechada.', 'SESSION_CLOSED');

    let approverId: string | null = null;
    if (p.type === 'SANGRIA') {
      approverId = await resolveApprover(tx, ctx, p.approverId, 'cash.approve');
      if (!approverId) throw new OpRejection('Sangria exige aprovação de um gerente.', 'APPROVAL_REQUIRED');
    }
    await tx.cashMovement.create({
      data: {
        id: p.movementId,
        sessionId: session.id,
        type: p.type,
        amountCents: p.amountCents,
        reason: p.reason || null,
        userId: ctx.user.id,
        approverId,
        createdAt: ctx.occurredAt,
      },
    });
    if (p.type === 'SANGRIA') {
      await this.audit.log(
        {
          userId: approverId,
          deviceId: ctx.deviceId,
          action: 'cash.sangria.approve',
          entity: 'cash_session',
          entityId: session.id,
          after: { movementId: p.movementId, amountCents: p.amountCents, reason: p.reason, operatorId: ctx.user.id },
        },
        tx,
      );
    }
    return { status: 'ACCEPTED', data: { movementId: p.movementId } };
  }

  async opClose(tx: Tx, ctx: OpContext, p: z.infer<typeof cashClosePayload>): Promise<OpOutcome> {
    const session = await tx.cashSession.findUnique({ where: { id: p.sessionId }, include: { device: true } });
    if (!session) throw new OpRejection('Sessão de caixa não encontrada.', 'SESSION_NOT_FOUND');
    if (session.status !== 'OPEN') throw new OpRejection('A sessão de caixa já está fechada.', 'SESSION_CLOSED');
    // trava a sessão contra fechamento concorrente
    await tx.$queryRaw`SELECT id FROM cash_sessions WHERE id = ${session.id}::uuid FOR UPDATE`;

    const expected = await this.expectedCash(tx, session.id);
    const difference = p.countedCashCents - expected;
    let approverId: string | null = null;
    if (difference !== 0) {
      approverId = await resolveApprover(tx, ctx, p.approverId, 'cash.approve');
      if (!approverId) throw new OpRejection('Fechamento com diferença exige aprovação de um gerente.', 'APPROVAL_REQUIRED');
    }
    const updated = await tx.cashSession.update({
      where: { id: session.id },
      data: {
        status: 'CLOSED',
        closedById: ctx.user.id,
        closedAt: ctx.occurredAt,
        countedCashCents: p.countedCashCents,
        expectedCashCents: expected,
        differenceCents: difference,
        justification: p.justification ?? null,
        checks: p.checks,
        closeApproverId: approverId,
      },
      include: { device: true },
    });
    await this.audit.log(
      {
        userId: approverId ?? ctx.user.id,
        deviceId: ctx.deviceId,
        action: difference !== 0 ? 'cash.close.approve_difference' : 'cash.close',
        entity: 'cash_session',
        entityId: session.id,
        after: { expectedCashCents: expected, countedCashCents: p.countedCashCents, differenceCents: difference, justification: p.justification ?? null, operatorId: ctx.user.id },
      },
      tx,
    );
    const opener = await tx.user.findUnique({ where: { id: updated.openedById }, select: { name: true } });
    return { status: 'ACCEPTED', data: { session: toSessionDto(updated, opener?.name ?? null) } };
  }
}

export function toSessionDto(s: SessionWithDevice, openedByName: string | null) {
  return {
    id: s.id,
    registerName: s.registerName,
    deviceId: s.deviceId,
    deviceCode: s.device.code,
    openedById: s.openedById,
    openedByName,
    openedAt: s.openedAt.toISOString(),
    openingCents: s.openingCents,
    status: s.status,
    closedAt: s.closedAt ? s.closedAt.toISOString() : null,
    countedCashCents: s.countedCashCents,
    expectedCashCents: s.expectedCashCents,
    differenceCents: s.differenceCents,
    justification: s.justification,
  };
}
