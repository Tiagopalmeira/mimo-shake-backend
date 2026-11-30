import { formatPct } from '../src/common/money';
import { addDays, businessDate, startOfBusinessDay } from '../src/common/time';
import { coverageDays, ReportsService } from '../src/reports/reports.service';
import { addStock, auth, loadCatalog, login, op, openSession, push, salePayload, Session, setupApp, TestCtx } from './helpers';

const DAY = 86_400_000;

describe('Relatórios: períodos, "comprar para amanhã" e números pt-BR', () => {
  let ctx: TestCtx;
  let admin: Session;

  beforeAll(async () => {
    ctx = await setupApp();
    admin = await login(ctx);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('regras puras: cobertura fracionária e percentuais em pt-BR', () => {
    expect(coverageDays(1, 29 / 28)).toBe(0.9);
    expect(coverageDays(0, 1)).toBe(0);
    expect(coverageDays(-3, 1)).toBe(0);
    expect(coverageDays(70, 10)).toBe(7);
    expect(formatPct(65.8)).toBe('65,8%');
    expect(formatPct(1348)).toBe('1.348%');
    expect(formatPct(10)).toBe('10%');
  });

  it('dashboard "7 dias" = últimos 7 dias incluindo hoje × 7 dias anteriores; mês × mesmo trecho do mês anterior', async () => {
    const cat = await loadCatalog(ctx, admin);
    const water = cat.byName('Água mineral 500 ml');
    await addStock(ctx, admin, water.id, 100);
    const sessionId = await openSession(ctx, admin, 0);
    const now = new Date();
    // venda há 5 dias (dentro dos últimos 7, mesmo que caia na semana-calendário anterior),
    // há 10 dias (janela anterior) e há 20 dias (fora das duas)
    const at = (daysAgo: number) => new Date(now.getTime() - daysAgo * DAY).toISOString();
    const sale = (qty: number) => salePayload(sessionId, [{ productId: water.id, quantity: qty, unitPriceCents: 400, totalCents: 400 * qty }]);
    const res = await push(ctx, admin, [
      op(admin, 'sale.create', sale(1), { createdAt: at(5) }),
      op(admin, 'sale.create', sale(2), { createdAt: at(10) }),
      op(admin, 'sale.create', sale(4), { createdAt: at(20) }),
    ]);
    expect(res.map((r) => r.status)).toEqual(['ACCEPTED', 'ACCEPTED', 'ACCEPTED']);

    const week = await ctx.http().get('/reports/dashboard?period=week').set(auth(admin)).expect(200);
    expect(week.body.label).toMatch(/^Últimos 7 dias/);
    expect(week.body.kpis.revenueCents).toBe(400);
    expect(week.body.kpis.previousRevenueCents).toBe(800);
    expect(week.body.kpis.revenueChangePct).toBe(-50);
    expect(week.body.compareLabel).toMatch(/7 dias anteriores/);
    expect(week.body.chart.points).toHaveLength(7);
    const today = businessDate(now);
    expect(week.body.chart.points[6].label).toContain(`${today.slice(8, 10)}/${today.slice(5, 7)}`);

    // Mês: mês até hoje × do dia 1 do mês anterior até o mesmo dia/horário (nunca o mês anterior inteiro)
    const month = await ctx.app.get(ReportsService).dashboard('month', new Date());
    expect(month.label).toMatch(/\(até \d{2}\/\d{2}\)$/);
    expect(month.compareLabel).toMatch(/^vs\. 01\/\d{2} a \d{2}\/\d{2}$/);
    const prevMonth = addDays(`${today.slice(0, 8)}01`, -1); // último dia do mês anterior
    const prevEndDay = Math.min(Number(today.slice(8, 10)), Number(prevMonth.slice(8, 10)));
    const expectedPrev = [
      { daysAgo: 5, cents: 400 },
      { daysAgo: 10, cents: 800 },
      { daysAgo: 20, cents: 1600 },
    ]
      .filter(({ daysAgo }) => {
        const d = businessDate(new Date(now.getTime() - daysAgo * DAY));
        return d.slice(0, 7) === prevMonth.slice(0, 7) && Number(d.slice(8, 10)) <= prevEndDay;
      })
      .reduce((a, s) => a + s.cents, 0);
    expect(month.kpis.previousRevenueCents).toBe(expectedPrev);
    expect(startOfBusinessDay(today).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('"comprar para amanhã": 0,9 dia de cobertura não vira zerado; saldo vem junto', async () => {
    const cat = await loadCatalog(ctx, admin);
    const water = cat.byName('Água mineral 500 ml');
    const bal = await ctx.prisma.stockBalance.findUnique({ where: { productId: water.id } });
    // deixa o saldo em 30 e vende 29 hoje → consumo 29/28 por dia, sobra 1 → 0,9 dia
    const current = bal?.quantity ?? 0;
    if (current < 30) await addStock(ctx, admin, water.id, 30 - current);
    await ctx.prisma.stockMovement.deleteMany({ where: { productId: water.id, type: 'SALE_OUT' } });
    const after = (await ctx.prisma.stockBalance.findUnique({ where: { productId: water.id } }))!.quantity;
    const sessionId = (await ctx.prisma.cashSession.findFirstOrThrow({ where: { status: 'OPEN' } })).id;
    const qty = after - 1;
    await push(ctx, admin, [op(admin, 'sale.create', salePayload(sessionId, [{ productId: water.id, quantity: qty, unitPriceCents: 400, totalCents: 400 * qty }]))]);
    expect((await ctx.prisma.stockBalance.findUnique({ where: { productId: water.id } }))!.quantity).toBe(1);

    const daily = await ctx.http().get('/reports/daily').set(auth(admin)).expect(200);
    const row = daily.body.toBuy.find((t: { productId: string }) => t.productId === water.id);
    expect(row).toMatchObject({ stockQuantity: 1, stockLabel: '1 un' });
    expect(row.daysLeft).toBeGreaterThan(0);
    expect(row.daysLeft).toBeLessThan(1);
    expect(row.daysLeft).toBe(coverageDays(1, qty / 28));

    // textos sem ponto decimal "en-US" (65.8%)
    const texts = [...daily.body.positives, ...daily.body.insights.flatMap((i: { evidence: string; metric?: string; title: string }) => [i.title, i.evidence, i.metric ?? ''])];
    for (const t of texts) expect(t).not.toMatch(/\d\.\d+%/);
  });
});
