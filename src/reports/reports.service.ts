import { Injectable } from '@nestjs/common';
import { PaymentMethod, Prisma, Unit } from '@prisma/client';
import { changePct, formatBRL, formatNumber, formatPct, pct, qtyLabel } from '../common/money';
import {
  addDays,
  addMonthsClamped,
  businessDate,
  businessHour,
  formatDayMonth,
  startOfBusinessDay,
  weekday,
  WEEKDAY_SHORT,
} from '../common/time';
import { PrismaService } from '../prisma/prisma.service';

const SALE_INCLUDE = {
  items: {
    include: {
      product: { select: { id: true, name: true, saleType: true, createdAt: true } },
      variant: { include: { size: { select: { name: true } }, flavor: { select: { name: true } } } },
    },
  },
  payments: true,
} satisfies Prisma.SaleInclude;
type ReportSale = Prisma.SaleGetPayload<{ include: typeof SALE_INCLUDE }>;

const METHODS: PaymentMethod[] = ['CASH', 'PIX', 'DEBIT', 'CREDIT'];
const WEEKDAY_LONG = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const SEVERITY_ORDER = { URGENT: 0, HIGH: 1, MEDIUM: 2 } as const;

type Severity = keyof typeof SEVERITY_ORDER;
export interface Insight {
  severity: Severity;
  title: string;
  evidence: string;
  action: string;
  metric?: string;
}

export type DashboardPeriod = 'today' | 'week' | 'month';

/** Dias de cobertura do saldo pelo consumo diário, com 1 casa decimal (para baixo, nunca superestima). */
export function coverageDays(quantity: number, dailyUse: number): number {
  if (quantity <= 0) return 0;
  return Math.max(0, Math.floor((quantity / dailyUse) * 10 + 1e-9) / 10);
}

const itemName = (i: ReportSale['items'][number]) => (i.variant?.size ? `${i.product.name} ${i.variant.size.name}` : i.product.name);
const itemNet = (i: ReportSale['items'][number]) => i.totalCents - i.discountCents;

@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  private sales(from: Date, to: Date): Promise<ReportSale[]> {
    return this.prisma.sale.findMany({ where: { soldAt: { gte: from, lt: to } }, include: SALE_INCLUDE, orderBy: { soldAt: 'asc' } });
  }

  private async financial(from: Date, to: Date) {
    const rows = await this.prisma.financialTransaction.groupBy({
      by: ['direction', 'origin'],
      where: { occurredAt: { gte: from, lt: to } },
      _sum: { amountCents: true },
    });
    const sum = (dir: string, origin?: string) =>
      rows.filter((r) => r.direction === dir && (!origin || r.origin === origin)).reduce((a, r) => a + (r._sum.amountCents ?? 0), 0);
    return {
      receivedCents: sum('IN') - sum('OUT', 'SALE_CANCEL'),
      expensesPaidCents: sum('OUT', 'PAYABLE'),
    };
  }

  private async cashDiff(from: Date, to: Date) {
    const r = await this.prisma.cashSession.aggregate({
      where: { status: 'CLOSED', closedAt: { gte: from, lt: to } },
      _sum: { differenceCents: true },
      _max: { closedAt: true },
    });
    return { diff: r._sum.differenceCents ?? 0, lastClosedAt: r._max.closedAt };
  }

  private paymentMix(sales: ReportSale[]) {
    const totals = Object.fromEntries(METHODS.map((m) => [m, 0])) as Record<PaymentMethod, number>;
    for (const s of sales) for (const p of s.payments) totals[p.method] += p.amountCents;
    const all = METHODS.reduce((a, m) => a + totals[m], 0);
    return METHODS.map((method) => ({ method, cents: totals[method], pct: pct(totals[method], all) }));
  }

  private byProduct(sales: ReportSale[]) {
    const map = new Map<string, { name: string; qty: number; unit: Unit; cents: number; costCents: number }>();
    for (const s of sales) {
      for (const i of s.items) {
        const name = itemName(i);
        const unit: Unit = i.product.saleType === 'WEIGHT' ? 'G' : 'UN';
        const cur = map.get(name) ?? { name, qty: 0, unit, cents: 0, costCents: 0 };
        cur.qty += i.quantity;
        cur.cents += itemNet(i);
        cur.costCents += i.costCents;
        map.set(name, cur);
      }
    }
    return [...map.values()]
      .sort((a, b) => b.cents - a.cents)
      .map((p) => ({
        name: p.name,
        qtyLabel: qtyLabel(p.qty, p.unit),
        cents: p.cents,
        costCents: p.costCents,
        marginPct: pct(p.cents - p.costCents, p.cents),
      }));
  }

  private async attention() {
    const today = new Date(`${businessDate()}T00:00:00.000Z`);
    const [late, tracked, openConflicts] = await Promise.all([
      this.prisma.payableInstallment.findMany({
        where: { status: { not: 'PAID' }, dueDate: { lt: today } },
        select: { amountCents: true, feesCents: true, paidCents: true },
      }),
      this.prisma.product.findMany({
        where: { active: true, minStock: { gt: 0 }, OR: [{ kind: 'SUPPLY' }, { trackStock: true }] },
        select: { minStock: true, balance: { select: { quantity: true } } },
      }),
      this.prisma.conflict.count({ where: { status: 'OPEN' } }),
    ]);
    const yesterday = await this.daily(addDays(businessDate(), -1));
    return {
      latePayables: { count: late.length, cents: late.reduce((a, r) => a + Math.max(0, r.amountCents + r.feesCents - r.paidCents), 0) },
      lowStockCount: tracked.filter((p) => (p.balance?.quantity ?? 0) <= p.minStock).length,
      openConflicts,
      insightsYesterday: yesterday.insights.length,
    };
  }

  // ================================================================== dashboard

  async dashboard(period: DashboardPeriod, now: Date = new Date()) {
    const today = businessDate(now);
    const now0 = startOfBusinessDay(today);
    const elapsedToday = now.getTime() - now0.getTime();
    let startDate: string;
    let prevStartDate: string;
    /** dia (do período anterior) equivalente a "hoje": a comparação vai até o mesmo horário desse dia */
    let prevEndDate: string;
    let label: string;
    let compareLabel: string;
    if (period === 'today') {
      startDate = today;
      prevStartDate = addDays(today, -1);
      prevEndDate = prevStartDate;
      label = `Hoje, ${formatDayMonth(today)}`;
      compareLabel = 'vs. ontem até o mesmo horário';
    } else if (period === 'week') {
      // Últimos 7 dias incluindo hoje × os 7 dias anteriores (mesmo horário no último dia).
      startDate = addDays(today, -6);
      prevStartDate = addDays(startDate, -7);
      prevEndDate = addDays(today, -7);
      label = `Últimos 7 dias (${formatDayMonth(startDate)} a ${formatDayMonth(today)})`;
      compareLabel = `vs. 7 dias anteriores (${formatDayMonth(prevStartDate)} a ${formatDayMonth(prevEndDate)})`;
    } else {
      // Mês até hoje × o mesmo trecho do mês anterior (dia 1 até o mesmo dia/horário).
      startDate = `${today.slice(0, 8)}01`;
      prevStartDate = addMonthsClamped(startDate, -1);
      prevEndDate = addMonthsClamped(today, -1);
      const months = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
      const m = months[Number(today.slice(5, 7)) - 1];
      label = `${m[0].toUpperCase()}${m.slice(1)} de ${today.slice(0, 4)} (até ${formatDayMonth(today)})`;
      compareLabel = `vs. ${formatDayMonth(prevStartDate)} a ${formatDayMonth(prevEndDate)}`;
    }
    const from = startOfBusinessDay(startDate);
    const to = now;
    const prevFrom = startOfBusinessDay(prevStartDate);
    const prevTo = new Date(Math.min(startOfBusinessDay(prevEndDate).getTime() + elapsedToday, from.getTime()));

    const [all, prevAll, fin, cash] = await Promise.all([this.sales(from, to), this.sales(prevFrom, prevTo), this.financial(from, to), this.cashDiff(from, to)]);
    const sales = all.filter((s) => s.status === 'COMPLETED');
    const prevSales = prevAll.filter((s) => s.status === 'COMPLETED');
    const revenueCents = sales.reduce((a, s) => a + s.totalCents, 0);
    const prevRevenue = prevSales.reduce((a, s) => a + s.totalCents, 0);
    const cogsCents = sales.reduce((a, s) => a + s.costCents, 0);

    let chart: { title: string; unit: 'count' | 'cents'; points: { label: string; value: number }[] };
    if (period === 'today') {
      const counts = new Map<number, number>();
      for (const s of sales) counts.set(businessHour(s.soldAt), (counts.get(businessHour(s.soldAt)) ?? 0) + 1);
      const hours = [...counts.keys()];
      const first = Math.min(10, ...hours);
      const last = Math.max(first, businessHour(now), ...hours);
      const points = [];
      for (let h = first; h <= last; h++) points.push({ label: `${String(h).padStart(2, '0')}h`, value: counts.get(h) ?? 0 });
      chart = { title: 'Vendas por hora', unit: 'count', points };
    } else {
      const byDay = new Map<string, number>();
      for (const s of sales) {
        const d = businessDate(s.soldAt);
        byDay.set(d, (byDay.get(d) ?? 0) + s.totalCents);
      }
      const points = [];
      for (let d = startDate; d <= today; d = addDays(d, 1)) {
        points.push({ label: period === 'week' ? `${WEEKDAY_SHORT[weekday(d)]} ${formatDayMonth(d)}` : d.slice(8, 10), value: byDay.get(d) ?? 0 });
      }
      chart = { title: 'Faturamento por dia', unit: 'cents', points };
    }

    const grossProfitCents = revenueCents - cogsCents;
    return {
      period,
      label,
      kpis: {
        revenueCents,
        salesCount: sales.length,
        avgTicketCents: sales.length ? Math.round(revenueCents / sales.length) : 0,
        receivedCents: fin.receivedCents,
        expensesPaidCents: fin.expensesPaidCents,
        cashDiffCents: cash.diff,
        revenueChangePct: changePct(revenueCents, prevRevenue),
        previousRevenueCents: prevRevenue,
      },
      compareLabel,
      chart,
      paymentMix: this.paymentMix(sales),
      topProducts: this.byProduct(sales)
        .slice(0, 5)
        .map((p) => ({ name: p.name, qtyLabel: p.qtyLabel, cents: p.cents })),
      result: {
        revenueCents,
        cogsCents,
        expensesPaidCents: fin.expensesPaidCents,
        grossProfitCents,
        netCents: grossProfitCents - fin.expensesPaidCents,
      },
      attention: await this.attention(),
    };
  }

  // ================================================================== relatório diário

  async daily(date: string) {
    const from = startOfBusinessDay(date);
    const to = startOfBusinessDay(addDays(date, 1));
    const histFrom = startOfBusinessDay(addDays(date, -28));

    const [all, history, lastWeekAll, cash] = await Promise.all([
      this.sales(from, to),
      this.sales(histFrom, from),
      this.sales(startOfBusinessDay(addDays(date, -7)), startOfBusinessDay(addDays(date, -6))),
      this.cashDiff(from, to),
    ]);
    const sales = all.filter((s) => s.status === 'COMPLETED');
    const cancelled = all.filter((s) => s.status === 'CANCELLED');
    const histSales = history.filter((s) => s.status === 'COMPLETED');
    const lastWeek = lastWeekAll.filter((s) => s.status === 'COMPLETED');

    const revenueCents = sales.reduce((a, s) => a + s.totalCents, 0);
    const costCents = sales.reduce((a, s) => a + s.costCents, 0);
    const grossProfitCents = revenueCents - costCents;
    const avgTicketCents = sales.length ? Math.round(revenueCents / sales.length) : 0;
    const lwRevenue = lastWeek.reduce((a, s) => a + s.totalCents, 0);
    const lwAvg = lastWeek.length ? Math.round(lwRevenue / lastWeek.length) : 0;

    // por hora
    const hourMap = new Map<number, { count: number; cents: number }>();
    for (const s of sales) {
      const h = businessHour(s.soldAt);
      const cur = hourMap.get(h) ?? { count: 0, cents: 0 };
      cur.count++;
      cur.cents += s.totalCents;
      hourMap.set(h, cur);
    }
    const byHour: { hour: number; count: number; cents: number }[] = [];
    if (hourMap.size) {
      const hours = [...hourMap.keys()];
      for (let h = Math.min(...hours); h <= Math.max(...hours); h++) byHour.push({ hour: h, ...(hourMap.get(h) ?? { count: 0, cents: 0 }) });
    }

    // por operador
    const operatorIds = [...new Set(all.map((s) => s.operatorId))];
    const operators = await this.prisma.user.findMany({ where: { id: { in: operatorIds } }, select: { id: true, name: true } });
    const opName = new Map(operators.map((u) => [u.id, u.name]));
    const byOperator = operatorIds
      .map((id) => {
        const mine = sales.filter((s) => s.operatorId === id);
        return {
          name: opName.get(id) ?? '—',
          salesCount: mine.length,
          cents: mine.reduce((a, s) => a + s.totalCents, 0),
          cancellations: cancelled.filter((s) => s.operatorId === id).length,
          discountsCents: mine.reduce((a, s) => a + s.discountCents, 0),
        };
      })
      .sort((a, b) => b.cents - a.cents);

    const toBuy = await this.toBuy(to);
    const insights = await this.insights(date, { from, to, sales, cancelled, histSales, byOperator, opName, toBuy });

    // pontos positivos
    const positives: string[] = [];
    const wd = WEEKDAY_LONG[weekday(date)];
    if (sales.length && lwRevenue && revenueCents > lwRevenue) {
      positives.push(`Faturamento ${formatPct(changePct(revenueCents, lwRevenue))} acima do mesmo dia da semana passada (${wd}).`);
    }
    if (sales.length && lwAvg && avgTicketCents > lwAvg) positives.push(`Ticket médio subiu ${formatBRL(avgTicketCents - lwAvg)} em relação à semana passada.`);
    const closedToday = await this.prisma.cashSession.count({ where: { status: 'CLOSED', closedAt: { gte: from, lt: to } } });
    const closedWithDiff = await this.prisma.cashSession.count({ where: { status: 'CLOSED', closedAt: { gte: from, lt: to }, differenceCents: { not: 0 } } });
    if (closedToday > 0 && closedWithDiff === 0) positives.push('Caixa fechado sem diferença.');
    if (sales.length && cancelled.length === 0) positives.push('Nenhum cancelamento no dia.');
    const margin = pct(grossProfitCents, revenueCents);
    if (revenueCents > 0 && margin >= 60) positives.push(`Margem bruta saudável: ${formatPct(margin)}.`);

    return {
      date,
      closedAt: cash.lastClosedAt ? cash.lastClosedAt.toISOString() : null,
      summary: {
        revenueCents,
        salesCount: sales.length,
        avgTicketCents,
        grossProfitCents,
        grossMarginPct: margin,
        cashDiffCents: cash.diff,
        vsLastWeek: {
          revenuePct: changePct(revenueCents, lwRevenue),
          salesDelta: sales.length - lastWeek.length,
          avgTicketDeltaCents: avgTicketCents - lwAvg,
        },
      },
      insights,
      positives,
      byHour,
      byProduct: this.byProduct(sales),
      byOperator,
      payments: this.paymentMix(sales),
      toBuy: toBuy.map((t) => ({
        productId: t.productId,
        name: t.name,
        quantityLabel: t.quantityLabel,
        daysLeft: t.daysLeft,
        stockQuantity: t.quantity,
        stockLabel: qtyLabel(t.quantity, t.unit),
      })),
    };
  }

  /** Itens a comprar: abaixo do mínimo ou com cobertura de até 3 dias pelo consumo médio de 28 dias. */
  private async toBuy(until: Date) {
    const since = new Date(until.getTime() - 28 * 86_400_000);
    const [products, usage] = await Promise.all([
      this.prisma.product.findMany({
        where: { active: true, OR: [{ kind: 'SUPPLY' }, { trackStock: true }] },
        select: { id: true, name: true, unit: true, minStock: true, balance: { select: { quantity: true } } },
        orderBy: { name: 'asc' },
      }),
      this.prisma.stockMovement.groupBy({
        by: ['productId'],
        where: { type: 'SALE_OUT', createdAt: { gte: since, lt: until } },
        _sum: { quantity: true },
      }),
    ]);
    const avg = new Map(usage.map((u) => [u.productId, -(u._sum.quantity ?? 0) / 28]));
    const out: { productId: string; name: string; unit: Unit; quantity: number; need: number; quantityLabel: string; daysLeft: number | null }[] = [];
    for (const p of products) {
      const qty = p.balance?.quantity ?? 0;
      const daily = avg.get(p.id) ?? 0;
      // Cobertura em dias com 1 casa (arredondada para baixo): 0,9 dia ≠ zerado. Saldo ≤ 0 → 0.
      const daysLeft = qty <= 0 ? 0 : daily > 0 ? coverageDays(qty, daily) : null;
      const low = (p.minStock > 0 && qty <= p.minStock) || (daysLeft !== null && daysLeft <= 3 && daily > 0);
      if (!low) continue;
      const target = Math.max(p.minStock * 2, Math.ceil(daily * 7));
      const need = Math.max(target - qty, p.minStock, 1);
      out.push({ productId: p.id, name: p.name, unit: p.unit, quantity: qty, need, quantityLabel: qtyLabel(need, p.unit), daysLeft });
    }
    return out.sort((a, b) => (a.daysLeft ?? 9999) - (b.daysLeft ?? 9999));
  }

  private async insights(
    date: string,
    d: {
      from: Date;
      to: Date;
      sales: ReportSale[];
      cancelled: ReportSale[];
      histSales: ReportSale[];
      byOperator: { name: string; salesCount: number; cents: number; cancellations: number; discountsCents: number }[];
      opName: Map<string, string>;
      toBuy: { productId: string; need: number; unit: Unit }[];
    },
  ): Promise<Insight[]> {
    const out: Insight[] = [];
    const wd = weekday(date);
    const sameWeekdayHist = d.histSales.filter((s) => weekday(businessDate(s.soldAt)) === wd);

    // 1. Estoque zerado no dia + vendas perdidas estimadas (média das 4 semanas, mesmo dia da semana)
    const dayMovements = await this.prisma.stockMovement.findMany({
      where: { createdAt: { gte: d.from, lt: d.to }, type: 'SALE_OUT' },
      select: { productId: true, status: true, createdAt: true },
    });
    const candidates = [...new Set(dayMovements.map((m) => m.productId))];
    if (candidates.length) {
      const [products, after, sellables] = await Promise.all([
        this.prisma.product.findMany({ where: { id: { in: candidates } }, select: { id: true, name: true, unit: true, balance: true } }),
        this.prisma.stockMovement.groupBy({
          by: ['productId'],
          where: { productId: { in: candidates }, status: 'APPLIED', createdAt: { gte: d.to } },
          _sum: { quantity: true },
        }),
        this.prisma.product.findMany({
          where: { kind: 'SELLABLE' },
          select: { id: true, name: true, trackStock: true, weightSupplyId: true, recipe: { select: { supplyId: true } }, flavors: { select: { baseSupplyId: true } } },
        }),
      ]);
      const laterDelta = new Map(after.map((a) => [a.productId, a._sum.quantity ?? 0]));
      for (const p of products) {
        const endBalance = (p.balance?.quantity ?? 0) - (laterDelta.get(p.id) ?? 0);
        const held = dayMovements.filter((m) => m.productId === p.id && m.status === 'PENDING_REVIEW');
        if (endBalance > 0 && held.length === 0) continue;
        const related = sellables.filter(
          (s) =>
            s.id === p.id ||
            s.weightSupplyId === p.id ||
            s.recipe.some((r) => r.supplyId === p.id) ||
            (s.recipe.some((r) => r.supplyId === null) && s.flavors.some((f) => f.baseSupplyId === p.id)),
        );
        const relatedIds = new Set(related.map((r) => r.id));
        const revenueOf = (list: ReportSale[]) =>
          list.reduce((a, s) => a + s.items.filter((i) => relatedIds.has(i.productId)).reduce((x, i) => x + itemNet(i), 0), 0);
        const weeks = new Set(sameWeekdayHist.map((s) => businessDate(s.soldAt))).size || 4;
        const avgRevenue = Math.round(revenueOf(sameWeekdayHist) / weeks);
        const todayRevenue = revenueOf(d.sales);
        const lost = Math.max(0, avgRevenue - todayRevenue);
        const firstHeld = held.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
        const when = firstHeld ? ` por volta das ${String(businessHour(firstHeld.createdAt)).padStart(2, '0')}h` : '';
        const suggestion = d.toBuy.find((t) => t.productId === p.id);
        out.push({
          severity: 'URGENT',
          title: `Estoque zerado: ${p.name}`,
          evidence:
            `O saldo de ${p.name} acabou${when} (${held.length} baixa(s) aguardando revisão). ` +
            `Média das últimas 4 semanas (${WEEKDAY_LONG[wd]}) em produtos que usam o item: ${formatBRL(avgRevenue)}; no dia: ${formatBRL(todayRevenue)}.`,
          action: `Repor ${p.name}${suggestion ? ` (sugestão: ${qtyLabel(suggestion.need, suggestion.unit)})` : ''} e revisar o estoque mínimo.`,
          ...(lost > 0 ? { metric: `~${formatBRL(lost)} em vendas perdidas` } : {}),
        });
      }
    }

    // 2. Concentração no pico: ≥35% das vendas numa janela de 2h
    if (d.sales.length >= 10) {
      const perHour = new Array(24).fill(0) as number[];
      for (const s of d.sales) perHour[businessHour(s.soldAt)]++;
      let best = 0;
      let bestHour = 0;
      for (let h = 0; h < 23; h++) {
        if (perHour[h] + perHour[h + 1] > best) {
          best = perHour[h] + perHour[h + 1];
          bestHour = h;
        }
      }
      const share = pct(best, d.sales.length);
      if (share >= 35) {
        out.push({
          severity: 'MEDIUM',
          title: 'Vendas concentradas no pico',
          evidence: `${formatPct(share)} das vendas (${formatNumber(best)} de ${formatNumber(d.sales.length)}) aconteceram entre ${bestHour}h e ${bestHour + 2}h.`,
          action: 'Reforce a equipe e deixe copos, sorvete e troco preparados antes desse horário.',
          metric: formatPct(share),
        });
      }
    }

    // 3. Queda do peso médio do self-service vs 4 semanas
    const weightItems = (list: ReportSale[]) => list.flatMap((s) => s.items.filter((i) => i.product.saleType === 'WEIGHT'));
    const todayW = weightItems(d.sales);
    const histW = weightItems(d.histSales);
    if (todayW.length >= 5 && histW.length >= 10) {
      const avgToday = todayW.reduce((a, i) => a + i.quantity, 0) / todayW.length;
      const avgHist = histW.reduce((a, i) => a + i.quantity, 0) / histW.length;
      const drop = Math.round(((avgHist - avgToday) / avgHist) * 1000) / 10;
      if (drop >= 10) {
        out.push({
          severity: drop >= 20 ? 'HIGH' : 'MEDIUM',
          title: 'Peso médio do self-service caiu',
          evidence: `Peso médio de ${formatNumber(Math.round(avgToday), 0)} g no dia contra ${formatNumber(Math.round(avgHist), 0)} g nas 4 semanas anteriores (−${formatPct(drop)}).`,
          action: 'Confira a reposição do buffet, a variedade de sabores e a balança.',
          metric: `−${formatPct(drop)}`,
        });
      }
    }

    // 4. Variações com poucas vendas em 7 dias
    const weekFrom = startOfBusinessDay(addDays(date, -6));
    const weekSales = [...d.histSales.filter((s) => s.soldAt >= weekFrom), ...d.sales];
    const products = await this.prisma.product.findMany({
      where: { kind: 'SELLABLE', active: true, createdAt: { lt: weekFrom }, OR: [{ sizes: { some: {} } }, { flavors: { some: {} } }] },
      include: { variants: { where: { active: true }, include: { size: true, flavor: true } } },
    });
    const weak: string[] = [];
    for (const p of products) {
      const items = weekSales.flatMap((s) => s.items.filter((i) => i.productId === p.id));
      if (items.length < 10) continue;
      for (const v of p.variants) {
        if ((v.size && !v.size.active) || (v.flavor && !v.flavor.active)) continue;
        const n = items.filter((i) => i.variantId === v.id).reduce((a, i) => a + i.quantity, 0);
        if (n <= 1) weak.push(`${[p.name, v.size?.name, v.flavor?.name].filter(Boolean).join(' ')} (${n})`);
      }
    }
    if (weak.length) {
      out.push({
        severity: 'MEDIUM',
        title: 'Variações com poucas vendas',
        evidence: `Nos últimos 7 dias: ${weak.slice(0, 6).join(', ')}${weak.length > 6 ? ` e mais ${weak.length - 6}` : ''}.`,
        action: 'Avalie tirar essas combinações do cardápio ou fazer uma promoção.',
        metric: `${weak.length} variação(ões)`,
      });
    }

    // 5. Diferenças de caixa no mês
    const monthFrom = startOfBusinessDay(`${date.slice(0, 8)}01`);
    const diffs = await this.prisma.cashSession.findMany({
      where: { status: 'CLOSED', closedAt: { gte: monthFrom, lt: d.to }, differenceCents: { not: 0 } },
      select: { differenceCents: true },
    });
    if (diffs.length) {
      const abs = diffs.reduce((a, s) => a + Math.abs(s.differenceCents ?? 0), 0);
      const net = diffs.reduce((a, s) => a + (s.differenceCents ?? 0), 0);
      out.push({
        severity: diffs.length >= 2 || abs >= 2000 ? 'HIGH' : 'MEDIUM',
        title: 'Diferenças de caixa no mês',
        evidence: `${diffs.length} fechamento(s) com diferença no mês, somando ${formatBRL(abs)} (saldo líquido ${formatBRL(net)}).`,
        action: 'Revise a conferência de troco, sangrias e o fechamento com a equipe.',
        metric: formatBRL(abs),
      });
    }

    // 6. Cancelamentos por operador
    for (const o of d.byOperator) {
      if (o.cancellations >= 2) {
        const cents = d.cancelled.filter((s) => d.opName.get(s.operatorId) === o.name).reduce((a, s) => a + s.totalCents, 0);
        out.push({
          severity: 'HIGH',
          title: `Cancelamentos: ${o.name}`,
          evidence: `${o.cancellations} vendas canceladas no dia (${formatBRL(cents)}).`,
          action: 'Confira os motivos registrados e converse com o operador.',
          metric: `${o.cancellations} cancelamentos`,
        });
      }
    }

    // 7. Descontos acima da média (dia vs média diária das 4 semanas)
    const dayDiscounts = d.sales.reduce((a, s) => a + s.discountCents, 0);
    const histDays = new Set(d.histSales.map((s) => businessDate(s.soldAt))).size;
    const avgDiscounts = histDays ? d.histSales.reduce((a, s) => a + s.discountCents, 0) / histDays : 0;
    if (dayDiscounts >= 1000 && dayDiscounts > avgDiscounts * 1.5) {
      const top = [...d.byOperator].sort((a, b) => b.discountsCents - a.discountsCents)[0];
      out.push({
        severity: 'MEDIUM',
        title: 'Descontos acima da média',
        evidence: `${formatBRL(dayDiscounts)} em descontos no dia contra média de ${formatBRL(Math.round(avgDiscounts))}/dia nas 4 semanas${top ? `; maior volume: ${top.name} (${formatBRL(top.discountsCents)})` : ''}.`,
        action: 'Verifique os motivos dos descontos concedidos.',
        metric: formatBRL(dayDiscounts),
      });
    }

    // 8. Descontos reprovados
    const rejected = d.sales.filter((s) => s.discountReview === 'REJECTED');
    if (rejected.length) {
      const names = [...new Set(rejected.map((s) => d.opName.get(s.operatorId) ?? '—'))];
      out.push({
        severity: 'HIGH',
        title: 'Descontos reprovados',
        evidence: `${rejected.length} desconto(s) reprovado(s) somando ${formatBRL(rejected.reduce((a, s) => a + s.discountCents, 0))} — ${names.join(', ')}.`,
        action: 'Reforce que descontos acima do limite exigem o PIN do gerente.',
        metric: `${rejected.length}`,
      });
    }

    return out.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  }
}
