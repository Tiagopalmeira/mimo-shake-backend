import { Body, Controller, Get, Injectable, Module, Param, Post, Query, Res } from '@nestjs/common';
import { PayableMethod, Prisma } from '@prisma/client';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AuthUser, CurrentUser, RequirePermissions } from '../auth/auth.decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import { addDays, addMonthsClamped, businessDate, dateOnly, dateOnlyToString, daysBetween, isValidDateString } from '../common/time';
import { UuidPipe, ZodPipe } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';

const zCents = z.number().int().min(0).max(1_000_000_000);

const supplierSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(120),
  document: z.string().trim().max(30).optional().nullable(),
  phone: z.string().trim().max(30).optional().nullable(),
});

const payableSchema = z
  .object({
    id: z.string().uuid(),
    supplierId: z.string().uuid().optional().nullable(),
    supplierName: z.string().trim().max(120).optional().nullable(),
    description: z.string().trim().min(1).max(200),
    totalCents: zCents.refine((v) => v > 0, 'valor deve ser maior que zero'),
    firstDueDate: z.string().refine(isValidDateString, 'data deve ser YYYY-MM-DD'),
    installments: z.number().int().min(1).max(120),
  })
  .refine((p) => p.totalCents >= p.installments, { message: 'valor menor que o número de parcelas', path: ['totalCents'] });

const paymentSchema = z.object({
  paymentId: z.string().uuid(),
  amountCents: zCents.refine((v) => v > 0, 'valor deve ser maior que zero'),
  feesCents: zCents.default(0),
  method: z.nativeEnum(PayableMethod),
  paidAt: z.string().datetime({ offset: true }).optional().nullable(),
  /** Só para `CASH` ("Dinheiro do caixa"): sessão aberta de onde sai o dinheiro. Sem ela, usa a sessão aberta do aparelho. */
  sessionId: z.string().uuid().optional().nullable(),
});

export const NO_OPEN_CASH_MESSAGE =
  'Para pagar com dinheiro do caixa é preciso ter um caixa aberto neste aparelho. Abra o caixa ou escolha outra forma de pagamento.';

const listQuery = z.object({ filter: z.enum(['late', 'week', 'open', 'paid']).optional() });

const INSTALLMENT_INCLUDE = {
  payable: { include: { supplier: true } },
  payments: { orderBy: { paidAt: 'asc' } },
} satisfies Prisma.PayableInstallmentInclude;
type FullInstallment = Prisma.PayableInstallmentGetPayload<{ include: typeof INSTALLMENT_INCLUDE }>;

/** Divide o total em parcelas iguais; o centavo residual vai na última. */
export function splitInstallments(totalCents: number, count: number): number[] {
  const base = Math.floor(totalCents / count);
  return Array.from({ length: count }, (_, i) => (i === count - 1 ? totalCents - base * (count - 1) : base));
}

@Injectable()
export class PayablesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // -------------------------------------------------------------- fornecedores
  async listSuppliers() {
    const rows = await this.prisma.supplier.findMany({ orderBy: { name: 'asc' } });
    return rows.map((s) => ({ id: s.id, name: s.name, document: s.document, phone: s.phone, active: s.active }));
  }

  async createSupplier(input: z.infer<typeof supplierSchema>) {
    if (input.id) {
      const ex = await this.prisma.supplier.findUnique({ where: { id: input.id } });
      if (ex) return { id: ex.id, name: ex.name, document: ex.document, phone: ex.phone, active: ex.active };
    }
    const s = await this.prisma.supplier.create({
      data: { id: input.id ?? randomUUID(), name: input.name, document: input.document ?? null, phone: input.phone ?? null },
    });
    return { id: s.id, name: s.name, document: s.document, phone: s.phone, active: s.active };
  }

  // -------------------------------------------------------------- parcelas
  private toDto(i: FullInstallment, userNames: Map<string, string>, today: string) {
    const due = dateOnlyToString(i.dueDate);
    return {
      id: i.id,
      payableId: i.payableId,
      supplierName: i.payable.supplier?.name ?? i.payable.supplierName ?? null,
      description: i.payable.description,
      number: i.number,
      count: i.count,
      dueDate: due,
      amountCents: i.amountCents,
      feesCents: i.feesCents,
      paidCents: i.paidCents,
      openCents: Math.max(0, i.amountCents + i.feesCents - i.paidCents),
      status: i.status,
      daysToDue: daysBetween(today, due),
      payments: i.payments.map((p) => ({
        id: p.id,
        amountCents: p.amountCents,
        feesCents: p.feesCents,
        method: p.method,
        paidAt: p.paidAt.toISOString(),
        userName: p.userId ? userNames.get(p.userId) ?? null : null,
      })),
    };
  }

  private async toDtos(rows: FullInstallment[]) {
    const ids = [...new Set(rows.flatMap((r) => r.payments.map((p) => p.userId)).filter((x): x is string => !!x))];
    const users = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    const names = new Map(users.map((u) => [u.id, u.name]));
    const today = businessDate();
    return rows.map((r) => this.toDto(r, names, today));
  }

  private whereFor(filter: 'late' | 'week' | 'open' | 'paid' | undefined): Prisma.PayableInstallmentWhereInput {
    const today = dateOnly(businessDate());
    const weekEnd = dateOnly(addDays(businessDate(), 7));
    switch (filter) {
      case 'late':
        return { status: { not: 'PAID' }, dueDate: { lt: today } };
      case 'week':
        return { status: { not: 'PAID' }, dueDate: { gte: today, lte: weekEnd } };
      case 'open':
        return { status: { not: 'PAID' } };
      case 'paid':
        return { status: 'PAID' };
      default:
        return {};
    }
  }

  async list(filter?: 'late' | 'week' | 'open' | 'paid') {
    const rows = await this.prisma.payableInstallment.findMany({
      where: this.whereFor(filter),
      include: INSTALLMENT_INCLUDE,
      orderBy: filter === 'paid' ? [{ dueDate: 'desc' }, { number: 'asc' }] : [{ dueDate: 'asc' }, { number: 'asc' }],
      take: 1000,
    });
    return this.toDtos(rows);
  }

  async summary() {
    const agg = async (filter: 'late' | 'week' | 'open') => {
      const rows = await this.prisma.payableInstallment.findMany({
        where: this.whereFor(filter),
        select: { amountCents: true, feesCents: true, paidCents: true },
      });
      return { count: rows.length, cents: rows.reduce((a, r) => a + Math.max(0, r.amountCents + r.feesCents - r.paidCents), 0) };
    };
    const [late, week, open, paid] = await Promise.all([
      agg('late'),
      agg('week'),
      agg('open'),
      this.prisma.payableInstallment.count({ where: { status: 'PAID' } }),
    ]);
    return { late, week, open, paid: { count: paid } };
  }

  async create(input: z.infer<typeof payableSchema>, actor: AuthUser): Promise<{ created: boolean; items: unknown[] }> {
    const existing = await this.prisma.payable.findUnique({ where: { id: input.id } });
    if (existing) {
      const rows = await this.prisma.payableInstallment.findMany({ where: { payableId: input.id }, include: INSTALLMENT_INCLUDE, orderBy: { number: 'asc' } });
      return { created: false, items: await this.toDtos(rows) };
    }
    let supplierId = input.supplierId ?? null;
    let supplierName = input.supplierName ?? null;
    if (supplierId) {
      const s = await this.prisma.supplier.findUnique({ where: { id: supplierId } });
      if (!s) throw badRequest('Fornecedor não encontrado.', 'INVALID_SUPPLIER');
      supplierName = s.name;
    } else if (supplierName) {
      const s =
        (await this.prisma.supplier.findFirst({ where: { name: { equals: supplierName, mode: 'insensitive' } } })) ??
        (await this.prisma.supplier.create({ data: { name: supplierName } }));
      supplierId = s.id;
      supplierName = s.name;
    }
    const amounts = splitInstallments(input.totalCents, input.installments);
    await this.prisma.$transaction(async (tx) => {
      await tx.payable.create({
        data: {
          id: input.id,
          supplierId,
          supplierName,
          description: input.description,
          totalCents: input.totalCents,
          createdById: actor.id,
          installments: {
            create: amounts.map((amountCents, i) => ({
              number: i + 1,
              count: input.installments,
              dueDate: dateOnly(addMonthsClamped(input.firstDueDate, i)),
              amountCents,
            })),
          },
        },
      });
      await this.audit.log(
        { userId: actor.id, deviceId: actor.deviceId, action: 'payable.create', entity: 'payable', entityId: input.id, after: { ...input, supplierId, supplierName }, ip: actor.ip },
        tx,
      );
    });
    const rows = await this.prisma.payableInstallment.findMany({ where: { payableId: input.id }, include: INSTALLMENT_INCLUDE, orderBy: { number: 'asc' } });
    return { created: true, items: await this.toDtos(rows) };
  }

  async pay(installmentId: string, input: z.infer<typeof paymentSchema>, actor: AuthUser) {
    const existing = await this.prisma.installmentPayment.findUnique({ where: { id: input.paymentId } });
    if (existing) {
      if (existing.installmentId !== installmentId) throw conflict('Identificador de pagamento já utilizado.', 'DUPLICATE');
      return this.getInstallment(installmentId);
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM payable_installments WHERE id = ${installmentId}::uuid FOR UPDATE`;
      const inst = await tx.payableInstallment.findUnique({ where: { id: installmentId }, include: { payable: true } });
      if (!inst) throw notFound('Parcela não encontrada.');
      const open = inst.amountCents + inst.feesCents - inst.paidCents;
      if (open <= 0) throw badRequest('Esta parcela já está quitada.', 'ALREADY_PAID');
      if (input.amountCents > open + input.feesCents) {
        throw badRequest('Valor pago maior que o saldo em aberto mais juros/multa.', 'AMOUNT_TOO_HIGH');
      }
      const fees = inst.feesCents + input.feesCents;
      const paid = inst.paidCents + input.amountCents;
      const status = paid >= inst.amountCents + fees ? 'PAID' : 'PARTIAL';
      const paidAt = input.paidAt ? new Date(input.paidAt) : new Date();

      // "Dinheiro do caixa": sai da gaveta → movimento na sessão aberta (entra no dinheiro esperado do fechamento).
      let cashSessionId: string | null = null;
      if (input.method === 'CASH') {
        const session = input.sessionId
          ? await tx.cashSession.findUnique({ where: { id: input.sessionId } })
          : actor.deviceId
            ? await tx.cashSession.findFirst({ where: { deviceId: actor.deviceId, status: 'OPEN' }, orderBy: { openedAt: 'desc' } })
            : null;
        if (!session || session.status !== 'OPEN') throw badRequest(NO_OPEN_CASH_MESSAGE, 'NO_OPEN_CASH_SESSION');
        await tx.$queryRaw`SELECT id FROM cash_sessions WHERE id = ${session.id}::uuid FOR UPDATE`;
        const locked = await tx.cashSession.findUnique({ where: { id: session.id } });
        if (!locked || locked.status !== 'OPEN') throw badRequest(NO_OPEN_CASH_MESSAGE, 'NO_OPEN_CASH_SESSION');
        cashSessionId = session.id;
        await tx.cashMovement.create({
          data: {
            id: randomUUID(),
            sessionId: session.id,
            type: 'PAYABLE_PAYMENT',
            amountCents: input.amountCents,
            reason: `Pagamento de conta: ${inst.payable.description} — parcela ${inst.number}/${inst.count}`.slice(0, 300),
            userId: actor.id,
            createdAt: new Date(),
          },
        });
      }
      await tx.installmentPayment.create({
        data: {
          id: input.paymentId,
          installmentId,
          amountCents: input.amountCents,
          feesCents: input.feesCents,
          method: input.method,
          paidAt,
          userId: actor.id,
        },
      });
      await tx.payableInstallment.update({ where: { id: installmentId }, data: { feesCents: fees, paidCents: paid, status } });
      await tx.financialTransaction.create({
        data: {
          direction: 'OUT',
          amountCents: input.amountCents,
          method: input.method,
          origin: 'PAYABLE',
          description: `${inst.payable.description} — parcela ${inst.number}/${inst.count}`,
          paymentId: input.paymentId,
          userId: actor.id,
          deviceId: actor.deviceId,
          occurredAt: paidAt,
        },
      });
      await this.audit.log(
        {
          userId: actor.id,
          deviceId: actor.deviceId,
          action: 'payable.payment',
          entity: 'payable_installment',
          entityId: installmentId,
          before: { paidCents: inst.paidCents, feesCents: inst.feesCents, status: inst.status },
          after: { paidCents: paid, feesCents: fees, status, amountCents: input.amountCents, method: input.method, cashSessionId },
          ip: actor.ip,
        },
        tx,
      );
    });
    return this.getInstallment(installmentId);
  }

  private async getInstallment(id: string) {
    const row = await this.prisma.payableInstallment.findUnique({ where: { id }, include: INSTALLMENT_INCLUDE });
    if (!row) throw notFound('Parcela não encontrada.');
    const [dto] = await this.toDtos([row]);
    return dto;
  }
}

@Controller()
@RequirePermissions('payables.manage')
export class PayablesController {
  constructor(private readonly payables: PayablesService) {}

  @Get('suppliers')
  suppliers() {
    return this.payables.listSuppliers();
  }

  @Post('suppliers')
  createSupplier(@Body(new ZodPipe(supplierSchema)) body: z.infer<typeof supplierSchema>) {
    return this.payables.createSupplier(body);
  }

  @Get('payables/summary')
  summary() {
    return this.payables.summary();
  }

  @Get('payables')
  list(@Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.payables.list(q.filter);
  }

  @Post('payables')
  async create(
    @Body(new ZodPipe(payableSchema)) body: z.infer<typeof payableSchema>,
    @CurrentUser() actor: AuthUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = await this.payables.create(body, actor);
    if (!r.created) res.status(200);
    return r.items;
  }

  @Post('payables/installments/:id/payments')
  pay(
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(paymentSchema)) body: z.infer<typeof paymentSchema>,
    @CurrentUser() actor: AuthUser,
  ) {
    return this.payables.pay(id, body, actor);
  }
}

@Module({ controllers: [PayablesController], providers: [PayablesService], exports: [PayablesService] })
export class PayablesModule {}
