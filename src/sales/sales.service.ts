import { Injectable } from '@nestjs/common';
import { ConflictType, Product, StockMovementStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { FullProduct, PRODUCT_INCLUDE, variantPrice } from '../catalog/product.mapper';
import { createConflict } from '../conflicts/conflict.factory';
import { OpRejection } from '../common/errors';
import {
  allocateProportionally,
  costMilliCents,
  formatBRL,
  formatPct,
  milliToCents,
  qtyLabel,
  roundHalfUpDiv,
  weightTotalCents,
} from '../common/money';
import { hasPermission } from '../common/permissions';
import { businessYear } from '../common/time';
import { Tx } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.module';
import { StockService } from '../stock/stock.service';
import { OpContext, OpOutcome, resolveApprover } from '../sync/op-context';

const zId = z.string().uuid();
const zCents = z.number().int().min(0).max(1_000_000_000);

export const saleCreatePayload = z
  .object({
    saleId: zId,
    sessionId: zId,
    localNumber: z.string().trim().min(1).max(40),
    items: z
      .array(
        z.object({
          itemId: zId,
          productId: zId,
          variantId: zId.nullable().optional(),
          quantity: z.number().int().min(1).max(1_000_000),
          unitPriceCents: zCents,
          totalCents: zCents,
          description: z.string().trim().max(200).default(''),
        }),
      )
      .min(1)
      .max(200),
    subtotalCents: zCents,
    discountCents: zCents,
    totalCents: zCents,
    discount: z
      .object({
        type: z.enum(['PERCENT', 'AMOUNT']),
        value: z.number().min(0).max(1_000_000_000),
        reason: z.string().trim().max(300).default(''),
        approverId: zId.nullable().optional(),
      })
      .nullable()
      .optional(),
    payments: z
      .array(
        z.object({
          paymentId: zId,
          method: z.enum(['CASH', 'PIX', 'DEBIT', 'CREDIT']),
          amountCents: zCents.refine((v) => v > 0, 'valor deve ser maior que zero'),
          receivedCents: zCents.nullable().optional(),
          changeCents: zCents.nullable().optional(),
        }),
      )
      .max(20),
  })
  .superRefine((p, ctx) => {
    const ids = [p.saleId, ...p.items.map((i) => i.itemId), ...p.payments.map((x) => x.paymentId)];
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: 'identificadores repetidos', path: ['items'] });
  });

export const saleCancelPayload = z.object({
  saleId: zId,
  reason: z.string().trim().min(1).max(300),
  approverId: zId.nullable().optional(),
});

type SalePayload = z.infer<typeof saleCreatePayload>;

interface Consumption {
  qty: number;
}

@Injectable()
export class SalesService {
  constructor(
    private readonly stock: StockService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  async opCreate(tx: Tx, ctx: OpContext, p: SalePayload): Promise<OpOutcome> {
    // Reenvio com outro opId da mesma venda: não duplica.
    const already = await tx.sale.findUnique({ where: { id: p.saleId } });
    if (already) return { status: 'ACCEPTED', data: { saleId: already.id, number: already.number, conflicts: [] } };

    const [itemClash, payClash] = await Promise.all([
      tx.saleItem.count({ where: { id: { in: p.items.map((i) => i.itemId) } } }),
      tx.salePayment.count({ where: { id: { in: p.payments.map((x) => x.paymentId) } } }),
    ]);
    if (itemClash || payClash) throw new OpRejection('Identificador de item ou pagamento já utilizado.', 'DUPLICATE_ID');

    const session = await tx.cashSession.findUnique({ where: { id: p.sessionId } });
    if (!session) throw new OpRejection('Sessão de caixa não encontrada.', 'SESSION_NOT_FOUND');

    const settings = await this.settings.get(tx);

    // ---- 1. Recalcula itens
    const productIds = [...new Set(p.items.map((i) => i.productId))];
    const products = await tx.product.findMany({ where: { id: { in: productIds } }, include: PRODUCT_INCLUDE });
    const productMap = new Map(products.map((x) => [x.id, x]));

    interface ComputedItem {
      input: SalePayload['items'][number];
      product: FullProduct;
      variantId: string | null;
      sizeId: string | null;
      flavorId: string | null;
      currentPrice: number;
    }
    const computed: ComputedItem[] = [];
    const divergences: { description: string; chargedCents: number; currentCents: number }[] = [];

    for (const [idx, item] of p.items.entries()) {
      const product = productMap.get(item.productId);
      if (!product) throw new OpRejection(`Produto do item ${idx + 1} não encontrado.`, 'PRODUCT_NOT_FOUND');
      if (product.kind !== 'SELLABLE') throw new OpRejection(`O item ${idx + 1} não é um produto vendável.`, 'NOT_SELLABLE');

      let variant = item.variantId ? product.variants.find((v) => v.id === item.variantId) : undefined;
      if (item.variantId && !variant) throw new OpRejection(`Variação do item ${idx + 1} não pertence ao produto.`, 'INVALID_VARIANT');
      if (!variant && !item.variantId) {
        if (product.sizes.length || product.flavors.length) {
          throw new OpRejection(`O item ${idx + 1} precisa de tamanho/sabor.`, 'VARIANT_REQUIRED');
        }
        variant = product.variants.find((v) => !v.sizeId && !v.flavorId);
      }
      const sizeId = variant?.sizeId ?? null;
      const flavorId = variant?.flavorId ?? null;

      let expectedTotal: number;
      let currentPrice: number;
      if (product.saleType === 'WEIGHT') {
        expectedTotal = weightTotalCents(item.quantity, item.unitPriceCents);
        currentPrice = product.priceCents;
      } else {
        expectedTotal = item.unitPriceCents * item.quantity;
        currentPrice = variantPrice(product, sizeId, flavorId);
      }
      if (expectedTotal !== item.totalCents) {
        throw new OpRejection(
          `Divergência de cálculo no item ${idx + 1} (${item.description || product.name}): esperado ${expectedTotal}, recebido ${item.totalCents}.`,
          'CALC_DIVERGENCE',
        );
      }
      if (currentPrice !== item.unitPriceCents) {
        divergences.push({ description: item.description || product.name, chargedCents: item.unitPriceCents, currentCents: currentPrice });
      }
      computed.push({ input: item, product, variantId: variant?.id ?? null, sizeId, flavorId, currentPrice });
    }

    const subtotal = p.items.reduce((a, i) => a + i.totalCents, 0);
    if (subtotal !== p.subtotalCents) {
      throw new OpRejection(`Divergência no subtotal: esperado ${subtotal}, recebido ${p.subtotalCents}.`, 'CALC_DIVERGENCE');
    }

    let discountExpected = 0;
    if (p.discount) {
      if (p.discount.type === 'PERCENT') {
        discountExpected = roundHalfUpDiv(subtotal * Math.round(p.discount.value * 100), 10_000);
      } else {
        // AMOUNT: valor em centavos (convenção do contrato); aceita também em reais (ex.: 2.4 → 240).
        const asCents = Math.round(p.discount.value);
        const fromReais = Math.round(p.discount.value * 100);
        discountExpected = p.discountCents === fromReais ? fromReais : asCents;
      }
    }
    if (discountExpected !== p.discountCents) {
      throw new OpRejection(`Divergência no desconto: esperado ${discountExpected}, recebido ${p.discountCents}.`, 'CALC_DIVERGENCE');
    }
    if (p.discountCents > subtotal) throw new OpRejection('Desconto maior que o subtotal.', 'CALC_DIVERGENCE');
    const total = subtotal - p.discountCents;
    if (total !== p.totalCents) throw new OpRejection(`Divergência no total: esperado ${total}, recebido ${p.totalCents}.`, 'CALC_DIVERGENCE');
    let paid = p.payments.reduce((a, x) => a + x.amountCents, 0);
    if (paid !== total) {
      // Tolerância: dinheiro informado como valor recebido (amount = received) com troco separado.
      const net = p.payments.map((x) =>
        x.method === 'CASH' && x.changeCents && x.receivedCents === x.amountCents && x.amountCents > x.changeCents
          ? { ...x, amountCents: x.amountCents - x.changeCents }
          : x,
      );
      const netPaid = net.reduce((a, x) => a + x.amountCents, 0);
      if (netPaid === total) {
        p.payments = net;
        paid = netPaid;
      }
    }
    if (paid !== total) throw new OpRejection(`A soma dos pagamentos (${paid}) difere do total (${total}).`, 'CALC_DIVERGENCE');

    // ---- 2. Consumo de estoque e custo
    const supplyIds = new Set<string>();
    for (const c of computed) {
      if (c.product.weightSupplyId) supplyIds.add(c.product.weightSupplyId);
      for (const r of c.product.recipe) if (r.supplyId) supplyIds.add(r.supplyId);
      for (const f of c.product.flavors) if (f.baseSupplyId) supplyIds.add(f.baseSupplyId);
    }
    const supplies = await tx.product.findMany({ where: { id: { in: [...supplyIds] } } });
    const supplyMap = new Map<string, Product>(supplies.map((s) => [s.id, s]));
    for (const c of computed) supplyMap.set(c.product.id, c.product);

    const consumption = new Map<string, Consumption>();
    const consume = (productId: string, qty: number) => {
      if (qty <= 0) return;
      const cur = consumption.get(productId) ?? { qty: 0 };
      cur.qty += qty;
      consumption.set(productId, cur);
    };
    const itemCosts: number[] = [];
    for (const c of computed) {
      const q = c.input.quantity;
      let milli = 0;
      const isWeight = c.product.saleType === 'WEIGHT';
      const recipeMultiplier = isWeight ? 1 : q;
      for (const r of c.product.recipe) {
        const quantities = new Map(r.quantities.map((x) => [x.key, x.quantity]));
        const perUnit = (c.sizeId && quantities.has(c.sizeId) ? quantities.get(c.sizeId) : quantities.get('default')) ?? 0;
        const supplyId = r.supplyId ?? c.product.flavors.find((f) => f.id === c.flavorId)?.baseSupplyId ?? null;
        if (!supplyId || perUnit <= 0) continue;
        const qty = perUnit * recipeMultiplier;
        consume(supplyId, qty);
        const s = supplyMap.get(supplyId);
        if (s) milli += costMilliCents(qty, s.unit, s.costCents);
      }
      if (isWeight) {
        if (c.product.weightSupplyId) {
          consume(c.product.weightSupplyId, q);
          const s = supplyMap.get(c.product.weightSupplyId);
          if (s) milli += costMilliCents(q, s.unit, s.costCents);
        } else {
          milli += costMilliCents(q, 'G', c.product.costCents);
        }
      } else if (c.product.trackStock) {
        consume(c.product.id, q);
        milli += costMilliCents(q, 'UN', c.product.costCents);
      } else if (c.product.recipe.length === 0) {
        milli += costMilliCents(q, 'UN', c.product.costCents);
      }
      itemCosts.push(milliToCents(milli));
    }

    // ---- 3. Número global e registros da venda
    const year = businessYear(ctx.occurredAt);
    const counter = await tx.$queryRaw<{ last: number }[]>`
      INSERT INTO sale_counters (year, last) VALUES (${year}, 1)
      ON CONFLICT (year) DO UPDATE SET last = sale_counters.last + 1
      RETURNING last`;
    const number = `${year}-${String(Number(counter[0].last)).padStart(6, '0')}`;

    // Desconto: aprovação
    const conflicts: ConflictType[] = [];
    let discountApproverId: string | null = null;
    let needsApproval = false;
    if (p.discountCents > 0) {
      const overLimit = p.discountCents * 100 > subtotal * settings.discountApprovalPercent;
      const operatorCanDiscount = hasPermission(ctx.user.role, 'sale.discount');
      if (overLimit || !operatorCanDiscount) {
        discountApproverId = await resolveApprover(tx, ctx, p.discount?.approverId, 'sale.discount.approve');
        needsApproval = !discountApproverId;
      }
    }

    const itemDiscounts = allocateProportionally(p.discountCents, p.items.map((i) => i.totalCents));
    await tx.sale.create({
      data: {
        id: p.saleId,
        number,
        localNumber: p.localNumber,
        opId: ctx.opId,
        deviceId: ctx.deviceId,
        sessionId: session.id,
        operatorId: ctx.user.id,
        subtotalCents: subtotal,
        discountCents: p.discountCents,
        totalCents: total,
        costCents: itemCosts.reduce((a, b) => a + b, 0),
        discountType: p.discount?.type ?? null,
        discountValue: p.discount?.value ?? null,
        discountReason: p.discount?.reason || null,
        discountApproverId,
        status: 'COMPLETED',
        soldAt: ctx.occurredAt,
        items: {
          create: computed.map((c, i) => ({
            id: c.input.itemId,
            productId: c.product.id,
            variantId: c.variantId,
            description: c.input.description || c.product.name,
            quantity: c.input.quantity,
            unitPriceCents: c.input.unitPriceCents,
            currentPriceCents: c.currentPrice,
            totalCents: c.input.totalCents,
            discountCents: itemDiscounts[i],
            costCents: itemCosts[i],
            sort: i,
          })),
        },
        payments: {
          create: p.payments.map((x) => ({
            id: x.paymentId,
            method: x.method,
            amountCents: x.amountCents,
            receivedCents: x.receivedCents ?? null,
            changeCents: x.changeCents ?? null,
          })),
        },
      },
    });

    // Financeiro (entrada por pagamento) e caixa (só dinheiro, líquido do troco)
    for (const x of p.payments) {
      await tx.financialTransaction.create({
        data: {
          direction: 'IN',
          amountCents: x.amountCents,
          method: x.method,
          origin: 'SALE',
          description: `Venda ${number}`,
          saleId: p.saleId,
          paymentId: x.paymentId,
          userId: ctx.user.id,
          deviceId: ctx.deviceId,
          occurredAt: ctx.occurredAt,
        },
      });
      if (x.method === 'CASH') {
        await tx.cashMovement.create({
          data: {
            id: randomUUID(),
            sessionId: session.id,
            type: 'SALE',
            amountCents: x.amountCents,
            reason: `Venda ${number}`,
            userId: ctx.user.id,
            saleId: p.saleId,
            createdAt: ctx.occurredAt,
          },
        });
      }
    }

    // ---- 4. Movimentos de estoque conforme a política de negativo
    const sortedSupplyIds = [...consumption.keys()].sort();
    for (const productId of sortedSupplyIds) {
      const qty = consumption.get(productId)!.qty;
      const available = await this.stock.lockBalance(tx, productId);
      const after = available - qty;
      const wouldBeNegative = after < 0;
      const hold = wouldBeNegative && settings.negativeStockPolicy === 'HOLD_FOR_REVIEW';
      const status: StockMovementStatus = hold ? 'PENDING_REVIEW' : 'APPLIED';
      const movementId = randomUUID();
      await tx.stockMovement.create({
        data: {
          id: movementId,
          productId,
          type: 'SALE_OUT',
          quantity: -qty,
          status,
          reason: `Venda ${number}`,
          userId: ctx.user.id,
          deviceId: ctx.deviceId,
          saleId: p.saleId,
          reference: number,
          appliedAt: hold ? null : ctx.occurredAt,
          createdAt: ctx.occurredAt,
        },
      });
      if (!hold) await this.stock.applyDelta(tx, productId, -qty);
      if (wouldBeNegative && settings.negativeStockPolicy !== 'ALLOW') {
        const supply = supplyMap.get(productId);
        const unit = supply?.unit ?? 'UN';
        conflicts.push('NEGATIVE_STOCK');
        await createConflict(tx, {
          type: 'NEGATIVE_STOCK',
          title: `Estoque insuficiente: ${supply?.name ?? 'produto'}`,
          description: hold
            ? `A venda ${number} precisa de ${qtyLabel(qty, unit)}, mas o saldo é ${qtyLabel(available, unit)}. A baixa aguarda revisão.`
            : `A venda ${number} deixou o saldo em ${qtyLabel(after, unit)}.`,
          data: {
            movementId,
            productId,
            productName: supply?.name ?? null,
            unit,
            required: qty,
            available,
            missing: -after,
            saleId: p.saleId,
            saleNumber: number,
            held: hold,
          },
          saleId: p.saleId,
          movementId,
          deviceId: ctx.deviceId,
          userId: ctx.user.id,
        });
      }
    }

    // ---- 5/6/2. Conflitos informativos
    if (needsApproval) {
      conflicts.push('DISCOUNT_WITHOUT_APPROVAL');
      const percent = subtotal ? Math.round((p.discountCents / subtotal) * 1000) / 10 : 0;
      await createConflict(tx, {
        type: 'DISCOUNT_WITHOUT_APPROVAL',
        title: `Desconto sem aprovação na venda ${number}`,
        description: `Desconto de ${formatBRL(p.discountCents)} (${formatPct(percent)}) acima do limite de ${formatPct(settings.discountApprovalPercent)} sem aprovação válida de gerente.`,
        data: {
          saleId: p.saleId,
          saleNumber: number,
          discountCents: p.discountCents,
          subtotalCents: subtotal,
          percent,
          limitPercent: settings.discountApprovalPercent,
          reason: p.discount?.reason ?? null,
          approverId: p.discount?.approverId ?? null,
        },
        saleId: p.saleId,
        deviceId: ctx.deviceId,
        userId: ctx.user.id,
      });
    } else if (discountApproverId) {
      await this.audit.log(
        {
          userId: discountApproverId,
          deviceId: ctx.deviceId,
          action: 'sale.discount.approve',
          entity: 'sale',
          entityId: p.saleId,
          after: { number, discountCents: p.discountCents, subtotalCents: subtotal, reason: p.discount?.reason ?? null, operatorId: ctx.user.id },
        },
        tx,
      );
    }

    if (session.status === 'CLOSED') {
      conflicts.push('SALE_ON_CLOSED_SESSION');
      await createConflict(tx, {
        type: 'SALE_ON_CLOSED_SESSION',
        title: `Venda ${number} em caixa já fechado`,
        description: `A venda ${p.localNumber} (${formatBRL(total)}) chegou depois do fechamento da sessão "${session.registerName}".`,
        data: { saleId: p.saleId, saleNumber: number, localNumber: p.localNumber, sessionId: session.id, totalCents: total },
        saleId: p.saleId,
        deviceId: ctx.deviceId,
        userId: ctx.user.id,
      });
    }

    if (divergences.length) {
      conflicts.push('PRICE_DIVERGENCE');
      await createConflict(tx, {
        type: 'PRICE_DIVERGENCE',
        title: `Preço divergente na venda ${number}`,
        description: divergences
          .map((d) => `${d.description}: cobrado ${formatBRL(d.chargedCents)}, atual ${formatBRL(d.currentCents)}`)
          .join('; '),
        data: { saleId: p.saleId, saleNumber: number, items: divergences },
        saleId: p.saleId,
        deviceId: ctx.deviceId,
        userId: ctx.user.id,
      });
    }

    return { status: 'ACCEPTED', data: { saleId: p.saleId, number, conflicts } };
  }

  async opCancel(tx: Tx, ctx: OpContext, p: z.infer<typeof saleCancelPayload>): Promise<OpOutcome> {
    const sale = await tx.sale.findUnique({ where: { id: p.saleId }, include: { payments: true, stockMovements: true } });
    if (!sale) throw new OpRejection('Venda não encontrada.', 'SALE_NOT_FOUND');
    await tx.$queryRaw`SELECT id FROM sales WHERE id = ${sale.id}::uuid FOR UPDATE`;
    const fresh = await tx.sale.findUniqueOrThrow({ where: { id: sale.id }, select: { status: true } });
    if (fresh.status === 'CANCELLED') throw new OpRejection('Esta venda já foi cancelada.', 'SALE_ALREADY_CANCELLED');

    const approverId = await resolveApprover(tx, ctx, p.approverId, 'sale.cancel');
    if (!approverId) throw new OpRejection('Cancelamento exige aprovação de um gerente.', 'APPROVAL_REQUIRED');

    // Estoque: estorna cada baixa (baixas pendentes são aplicadas antes, para manter o histórico coerente)
    for (const m of sale.stockMovements.filter((x) => x.type === 'SALE_OUT').sort((a, b) => a.productId.localeCompare(b.productId))) {
      await this.stock.lockBalance(tx, m.productId);
      if (m.status === 'PENDING_REVIEW') {
        await tx.stockMovement.update({ where: { id: m.id }, data: { status: 'APPLIED', appliedAt: new Date() } });
        await this.stock.applyDelta(tx, m.productId, m.quantity);
        await tx.conflict.updateMany({
          where: { movementId: m.id, status: 'OPEN' },
          data: { status: 'RESOLVED', resolution: 'SALE_CANCELLED', note: 'Venda cancelada', resolvedById: approverId, resolvedAt: new Date() },
        });
      }
      await tx.stockMovement.create({
        data: {
          id: randomUUID(),
          productId: m.productId,
          type: 'REVERSAL',
          quantity: -m.quantity,
          status: 'APPLIED',
          reason: `Cancelamento da venda ${sale.number}`,
          userId: ctx.user.id,
          deviceId: ctx.deviceId,
          saleId: sale.id,
          reversalOfId: m.id,
          reference: sale.number,
          appliedAt: ctx.occurredAt,
          createdAt: ctx.occurredAt,
        },
      });
      await this.stock.applyDelta(tx, m.productId, -m.quantity);
    }

    // Financeiro: saída (estorno) por pagamento
    for (const x of sale.payments) {
      await tx.financialTransaction.create({
        data: {
          direction: 'OUT',
          amountCents: x.amountCents,
          method: x.method,
          origin: 'SALE_CANCEL',
          description: `Estorno da venda ${sale.number}`,
          saleId: sale.id,
          paymentId: x.id,
          userId: ctx.user.id,
          deviceId: ctx.deviceId,
          occurredAt: ctx.occurredAt,
        },
      });
    }

    // Caixa: devolução em dinheiro sai da gaveta aberta deste dispositivo (ou da sessão da venda)
    const cashBack = sale.payments.filter((x) => x.method === 'CASH').reduce((a, x) => a + x.amountCents, 0);
    if (cashBack > 0) {
      const open = await tx.cashSession.findFirst({ where: { deviceId: ctx.deviceId, status: 'OPEN' }, orderBy: { openedAt: 'desc' } });
      await tx.cashMovement.create({
        data: {
          id: randomUUID(),
          sessionId: open?.id ?? sale.sessionId,
          type: 'REFUND',
          amountCents: cashBack,
          reason: `Cancelamento da venda ${sale.number}`,
          userId: ctx.user.id,
          approverId,
          saleId: sale.id,
          createdAt: ctx.occurredAt,
        },
      });
    }

    await tx.sale.update({
      where: { id: sale.id },
      data: {
        status: 'CANCELLED',
        cancelReason: p.reason,
        cancelledAt: ctx.occurredAt,
        cancelledById: ctx.user.id,
        cancelApproverId: approverId,
      },
    });
    await this.audit.log(
      {
        userId: approverId,
        deviceId: ctx.deviceId,
        action: 'sale.cancel',
        entity: 'sale',
        entityId: sale.id,
        before: { status: 'COMPLETED', number: sale.number, totalCents: sale.totalCents },
        after: { status: 'CANCELLED', reason: p.reason, operatorId: ctx.user.id },
      },
      tx,
    );
    return { status: 'ACCEPTED', data: { saleId: sale.id, number: sale.number } };
  }
}
