import { randomUUID } from 'node:crypto';
import { addStock, auth, Catalog, loadCatalog, login, op, openSession, push, salePayload, Session, setupApp, TestCtx } from './helpers';

describe('Caixa, contas a pagar e relatórios', () => {
  let ctx: TestCtx;
  let admin: Session;
  let cat: Catalog;

  beforeAll(async () => {
    ctx = await setupApp();
    admin = await login(ctx);
    cat = await loadCatalog(ctx, admin);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('fechamento de caixa: esperado = abertura + vendas em dinheiro + suprimentos − sangrias − estornos', async () => {
    await ctx.http().post('/users').set(auth(admin)).send({ name: 'Caixa Caio', email: 'caio@mimo.test', password: 'senha-caio-1', role: 'CASHIER' }).expect(201);
    const cashier = await login(ctx, 'caio@mimo.test', 'senha-caio-1');
    const sessionId = await openSession(ctx, cashier, 10000);
    const water = cat.byName('Água mineral 500 ml');
    await addStock(ctx, admin, water.id, 20);

    const sale = salePayload(sessionId, [{ productId: water.id, quantity: 3, unitPriceCents: 400, totalCents: 1200 }], {
      payments: [{ method: 'CASH', amountCents: 1200, receivedCents: 2000, changeCents: 800 }],
    });
    const sale2 = salePayload(sessionId, [{ productId: water.id, quantity: 1, unitPriceCents: 400, totalCents: 400 }], {
      payments: [{ method: 'DEBIT', amountCents: 400 }],
    });
    const results = await push(ctx, cashier, [
      op(cashier, 'sale.create', sale),
      op(cashier, 'sale.create', sale2),
      op(cashier, 'cash.movement', { movementId: randomUUID(), sessionId, type: 'SUPRIMENTO', amountCents: 500, reason: 'troco' }),
      // sangria sem aprovador: caixa não tem cash.approve → rejeitada
      op(cashier, 'cash.movement', { movementId: randomUUID(), sessionId, type: 'SANGRIA', amountCents: 3000, reason: 'cofre' }),
      op(cashier, 'cash.movement', { movementId: randomUUID(), sessionId, type: 'SANGRIA', amountCents: 3000, reason: 'cofre', approverId: admin.userId }),
    ]);
    expect(results.map((r) => r.status)).toEqual(['ACCEPTED', 'ACCEPTED', 'ACCEPTED', 'REJECTED', 'ACCEPTED']);
    expect(results[3].code).toBe('APPROVAL_REQUIRED');

    // contagem às cegas: CASHIER não vê o esperado com o caixa aberto
    const blind = await ctx.http().get(`/cash/sessions/${sessionId}/summary`).set(auth(cashier)).expect(200);
    expect(blind.body.expectedCashCents).toBeNull();
    expect(blind.body.salesCount).toBe(2);
    expect(blind.body.salesByMethod).toEqual({ CASH: 1200, PIX: 0, DEBIT: 400, CREDIT: 0 });
    const full = await ctx.http().get(`/cash/sessions/${sessionId}/summary`).set(auth(admin)).expect(200);
    const expected = 10000 + 1200 + 500 - 3000; // 8700
    expect(full.body.expectedCashCents).toBe(expected);
    expect(full.body.movements.map((m: { type: string }) => m.type)).toEqual(['OPENING', 'SUPRIMENTO', 'SANGRIA']);

    // diferença sem aprovação → rejeitado; com aprovação do gerente → fecha
    const [noApproval] = await push(ctx, cashier, [op(cashier, 'cash.close', { sessionId, countedCashCents: 8600, checks: { pix: 0, debit: 400, credit: 0 } })]);
    expect(noApproval.status).toBe('REJECTED');
    const [closed] = await push(ctx, cashier, [
      op(cashier, 'cash.close', { sessionId, countedCashCents: 8600, checks: { pix: 0, debit: 400, credit: 0 }, justification: 'faltou troco', approverId: admin.userId }),
    ]);
    expect(closed.status).toBe('ACCEPTED');
    expect(closed.data.session).toMatchObject({ status: 'CLOSED', expectedCashCents: expected, countedCashCents: 8600, differenceCents: -100 });

    const after = await ctx.http().get(`/cash/sessions/${sessionId}/summary`).set(auth(cashier)).expect(200);
    expect(after.body.expectedCashCents).toBe(expected);
    const list = await ctx.http().get('/cash/sessions?status=CLOSED').set(auth(admin)).expect(200);
    expect(list.body[0]).toMatchObject({ id: sessionId, deviceCode: cashier.deviceCode, openedByName: 'Caixa Caio', differenceCents: -100 });
  });

  it('contas a pagar: parcelas mensais com resíduo na última; pagamento parcial + juros', async () => {
    const res = await ctx
      .http()
      .post('/payables')
      .set(auth(admin))
      .send({ id: randomUUID(), supplierName: 'Laticínios Serra', description: 'Leite e creme', totalCents: 10000, firstDueDate: '2026-01-31', installments: 3 })
      .expect(201);
    expect(res.body.map((i: { amountCents: number }) => i.amountCents)).toEqual([3333, 3333, 3334]);
    expect(res.body.map((i: { dueDate: string }) => i.dueDate)).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
    expect(res.body[0]).toMatchObject({ number: 1, count: 3, supplierName: 'Laticínios Serra', status: 'OPEN', openCents: 3333 });
    expect(await ctx.prisma.financialTransaction.count({ where: { origin: 'PAYABLE' } })).toBe(0);

    const first = res.body[0];
    const partial = await ctx
      .http()
      .post(`/payables/installments/${first.id}/payments`)
      .set(auth(admin))
      .send({ paymentId: randomUUID(), amountCents: 2000, feesCents: 150, method: 'PIX' })
      .expect(201);
    expect(partial.body).toMatchObject({ status: 'PARTIAL', feesCents: 150, paidCents: 2000, openCents: 3333 + 150 - 2000 });
    expect(partial.body.payments).toHaveLength(1);

    // acima do aberto + juros → 400
    await ctx.http().post(`/payables/installments/${first.id}/payments`).set(auth(admin)).send({ paymentId: randomUUID(), amountCents: 99999, feesCents: 0, method: 'PIX' }).expect(400);

    const done = await ctx
      .http()
      .post(`/payables/installments/${first.id}/payments`)
      .set(auth(admin))
      .send({ paymentId: randomUUID(), amountCents: 1483, feesCents: 0, method: 'BOLETO' })
      .expect(201);
    expect(done.body).toMatchObject({ status: 'PAID', openCents: 0, paidCents: 3483 });

    const out = await ctx.prisma.financialTransaction.findMany({ where: { origin: 'PAYABLE' } });
    expect(out.map((o) => o.amountCents).sort()).toEqual([1483, 2000]);
    expect(out.every((o) => o.direction === 'OUT')).toBe(true);

    const summary = await ctx.http().get('/payables/summary').set(auth(admin)).expect(200);
    expect(summary.body).toMatchObject({ late: { count: 2, cents: 6667 }, open: { count: 2, cents: 6667 }, paid: { count: 1 } });
    const late = await ctx.http().get('/payables?filter=late').set(auth(admin)).expect(200);
    expect(late.body).toHaveLength(2);
    expect(late.body[0].daysToDue).toBeLessThan(0);
    const suppliers = await ctx.http().get('/suppliers').set(auth(admin)).expect(200);
    expect(suppliers.body.map((s: { name: string }) => s.name)).toContain('Laticínios Serra');
  });

  it('relatórios: dashboard e diário no formato do contrato', async () => {
    const sessionId = await openSession(ctx, admin, 0);
    const weight = cat.byName('Sorvete no peso');
    await push(ctx, admin, [op(admin, 'sale.create', salePayload(sessionId, [{ productId: weight.id, quantity: 500, unitPriceCents: 2990, totalCents: 1495 }], { payments: [{ method: 'CREDIT', amountCents: 1495 }] }))]);

    for (const period of ['today', 'week', 'month']) {
      const res = await ctx.http().get(`/reports/dashboard?period=${period}`).set(auth(admin)).expect(200);
      const b = res.body;
      expect(b.period).toBe(period);
      expect(typeof b.label).toBe('string');
      expect(b.kpis).toEqual({
        revenueCents: expect.any(Number),
        salesCount: expect.any(Number),
        avgTicketCents: expect.any(Number),
        receivedCents: expect.any(Number),
        expensesPaidCents: expect.any(Number),
        cashDiffCents: expect.any(Number),
        revenueChangePct: expect.any(Number),
        previousRevenueCents: expect.any(Number),
      });
      expect(b.kpis.salesCount).toBeGreaterThanOrEqual(3);
      expect(b.kpis.expensesPaidCents).toBe(3483);
      expect(b.chart).toMatchObject({ title: expect.any(String), unit: period === 'today' ? 'count' : 'cents' });
      expect(Array.isArray(b.chart.points)).toBe(true);
      expect(b.paymentMix.map((m: { method: string }) => m.method)).toEqual(['CASH', 'PIX', 'DEBIT', 'CREDIT']);
      expect(b.topProducts[0]).toEqual({ name: expect.any(String), qtyLabel: expect.any(String), cents: expect.any(Number) });
      expect(b.result).toEqual({
        revenueCents: b.kpis.revenueCents,
        cogsCents: expect.any(Number),
        expensesPaidCents: 3483,
        grossProfitCents: b.kpis.revenueCents - b.result.cogsCents,
        netCents: b.kpis.revenueCents - b.result.cogsCents - 3483,
      });
      expect(b.attention).toEqual({
        latePayables: { count: 2, cents: 6667 },
        lowStockCount: expect.any(Number),
        openConflicts: expect.any(Number),
        insightsYesterday: expect.any(Number),
      });
    }

    const daily = await ctx.http().get('/reports/daily').set(auth(admin)).expect(200);
    const d = daily.body;
    expect(d.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(d.summary).toEqual({
      revenueCents: expect.any(Number),
      salesCount: expect.any(Number),
      avgTicketCents: expect.any(Number),
      grossProfitCents: expect.any(Number),
      grossMarginPct: expect.any(Number),
      cashDiffCents: -100,
      vsLastWeek: { revenuePct: expect.any(Number), salesDelta: expect.any(Number), avgTicketDeltaCents: expect.any(Number) },
    });
    expect(d.closedAt).toEqual(expect.any(String));
    expect(Array.isArray(d.insights)).toBe(true);
    // diferença de caixa no mês gera insight determinístico
    expect(d.insights.some((i: { title: string }) => /caixa/i.test(i.title))).toBe(true);
    for (const i of d.insights) expect(['URGENT', 'HIGH', 'MEDIUM']).toContain(i.severity);
    expect(Array.isArray(d.positives)).toBe(true);
    expect(d.byHour[0]).toEqual({ hour: expect.any(Number), count: expect.any(Number), cents: expect.any(Number) });
    expect(d.byProduct.find((p: { name: string }) => p.name === 'Sorvete no peso')).toMatchObject({ qtyLabel: '0,5 kg', cents: 1495, costCents: 1100 });
    expect(d.byOperator[0]).toEqual({ name: expect.any(String), salesCount: expect.any(Number), cents: expect.any(Number), cancellations: 0, discountsCents: 0 });
    expect(d.payments).toHaveLength(4);
    expect(Array.isArray(d.toBuy)).toBe(true);
    expect(d.toBuy.length).toBeGreaterThan(0);
    expect(d.toBuy[0]).toEqual({
      productId: expect.any(String),
      name: expect.any(String),
      quantityLabel: expect.any(String),
      daysLeft: expect.anything(),
      stockQuantity: expect.any(Number),
      stockLabel: expect.any(String),
    });

    // CASHIER não acessa relatórios
    const cashier = await login(ctx, 'caio@mimo.test', 'senha-caio-1');
    await ctx.http().get('/reports/daily').set(auth(cashier)).expect(403);
    await ctx.http().get('/reports/daily?date=2026-02-30').set(auth(admin)).expect(400);
  });
});
