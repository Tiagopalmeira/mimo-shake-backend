import { randomUUID } from 'node:crypto';
import { addStock, auth, balance, Catalog, loadCatalog, login, op, openSession, push, salePayload, Session, setupApp, TestCtx } from './helpers';

describe('Sincronização de vendas (sale.create / sale.cancel)', () => {
  let ctx: TestCtx;
  let admin: Session;
  let cat: Catalog;
  let sessionId: string;

  beforeAll(async () => {
    ctx = await setupApp();
    admin = await login(ctx);
    cat = await loadCatalog(ctx, admin);
    sessionId = await openSession(ctx, admin, 10000);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('venda completa: venda, pagamentos, entrada financeira, caixa e baixa pela ficha técnica', async () => {
    const ids = {
      copo500: cat.byName('Copo 500 ml').id,
      tampa: cat.byName('Tampa').id,
      canudo: cat.byName('Canudo').id,
      leite: cat.byName('Leite integral').id,
      choco: cat.byName('Sorvete base Chocolate').id,
      self: cat.byName('Sorvete self-service').id,
    };
    await addStock(ctx, admin, ids.copo500, 10);
    await addStock(ctx, admin, ids.tampa, 10);
    await addStock(ctx, admin, ids.canudo, 10);
    await addStock(ctx, admin, ids.leite, 2000);
    await addStock(ctx, admin, ids.choco, 3000);
    await addStock(ctx, admin, ids.self, 5000);

    const shake = cat.byName('Milkshake');
    const v = cat.shakeVariant('500 ml', 'Chocolate');
    expect(v.priceCents).toBe(2000);
    const weight = cat.byName('Sorvete no peso');
    const payload = salePayload(
      sessionId,
      [
        { productId: shake.id, variantId: v.id, quantity: 2, unitPriceCents: 2000, totalCents: 4000, description: 'Milkshake 500 ml Chocolate' },
        { productId: weight.id, quantity: 750, unitPriceCents: 2990, totalCents: 2243, description: 'Sorvete no peso' },
      ],
      { payments: [{ method: 'PIX', amountCents: 1243 }, { method: 'CASH', amountCents: 5000, receivedCents: 6000, changeCents: 1000 }] },
    );
    const [r] = await push(ctx, admin, [op(admin, 'sale.create', payload)]);
    expect(r.status).toBe('ACCEPTED');
    expect(r.data.number).toMatch(/^\d{4}-000001$/);
    expect(r.data.conflicts).toEqual([]);

    const sale = await ctx.prisma.sale.findUniqueOrThrow({ where: { id: payload.saleId }, include: { items: true, payments: true } });
    expect(sale.totalCents).toBe(6243);
    expect(sale.items).toHaveLength(2);
    expect(sale.payments).toHaveLength(2);
    expect(sale.costCents).toBeGreaterThan(0);

    const fin = await ctx.prisma.financialTransaction.findMany({ where: { saleId: sale.id } });
    expect(fin).toHaveLength(2);
    expect(fin.every((f) => f.direction === 'IN')).toBe(true);
    expect(fin.reduce((a, f) => a + f.amountCents, 0)).toBe(6243);

    const cash = await ctx.prisma.cashMovement.findMany({ where: { saleId: sale.id } });
    expect(cash).toHaveLength(1);
    expect(cash[0]).toMatchObject({ type: 'SALE', amountCents: 5000 });

    expect(await balance(ctx, ids.copo500)).toBe(8);
    expect(await balance(ctx, ids.tampa)).toBe(8);
    expect(await balance(ctx, ids.canudo)).toBe(8);
    expect(await balance(ctx, ids.leite)).toBe(2000 - 400);
    expect(await balance(ctx, ids.choco)).toBe(3000 - 500);
    expect(await balance(ctx, ids.self)).toBe(5000 - 750);
    const mov = await ctx.prisma.stockMovement.findMany({ where: { saleId: sale.id } });
    expect(mov.every((m) => m.type === 'SALE_OUT' && m.status === 'APPLIED')).toBe(true);

    // movimentos aparecem no histórico do insumo
    const hist = await ctx.http().get(`/stock/${ids.leite}/movements?limit=10`).set(auth(admin)).expect(200);
    expect(hist.body[0]).toMatchObject({ type: 'SALE_OUT', quantity: -400, status: 'APPLIED', reference: r.data.number });
  });

  it('mesmo opId enviado duas vezes → uma venda; segundo resultado duplicate', async () => {
    const water = cat.byName('Água mineral 500 ml');
    await addStock(ctx, admin, water.id, 5);
    const payload = salePayload(sessionId, [{ productId: water.id, quantity: 1, unitPriceCents: 400, totalCents: 400 }]);
    const operation = op(admin, 'sale.create', payload);
    const [first] = await push(ctx, admin, [operation]);
    const [second] = await push(ctx, admin, [operation]);
    expect(first.status).toBe('ACCEPTED');
    expect(first.duplicate).toBeUndefined();
    expect(second).toMatchObject({ opId: operation.opId, status: 'ACCEPTED', duplicate: true });
    expect(second.data.number).toBe(first.data.number);
    expect(await ctx.prisma.sale.count({ where: { id: payload.saleId } })).toBe(1);
    expect(await balance(ctx, water.id)).toBe(4); // trackStock: baixa do próprio produto
  });

  it('peso: 750 g × R$ 29,90/kg = 2243 centavos (meio para cima)', async () => {
    const weight = cat.byName('Sorvete no peso');
    const ok = salePayload(sessionId, [{ productId: weight.id, quantity: 750, unitPriceCents: 2990, totalCents: 2243 }]);
    const [r1] = await push(ctx, admin, [op(admin, 'sale.create', ok)]);
    expect(r1.status).toBe('ACCEPTED');
    // 2242 (arredondamento bancário) é rejeitado
    const bad = salePayload(sessionId, [{ productId: weight.id, quantity: 750, unitPriceCents: 2990, totalCents: 2242 }]);
    const [r2] = await push(ctx, admin, [op(admin, 'sale.create', bad)]);
    expect(r2.status).toBe('REJECTED');
    expect(r2.code).toBe('CALC_DIVERGENCE');
  });

  it('divergência de total ou pagamentos → REJECTED (nada é gravado)', async () => {
    const casquinha = cat.byName('Casquinha');
    const p1 = salePayload(sessionId, [{ productId: casquinha.id, quantity: 2, unitPriceCents: 300, totalCents: 600 }], { totalCents: 500, payments: [{ method: 'PIX', amountCents: 500 }] });
    const [r1] = await push(ctx, admin, [op(admin, 'sale.create', p1)]);
    expect(r1.status).toBe('REJECTED');
    expect(r1.error).toMatch(/total/i);
    expect(await ctx.prisma.sale.count({ where: { id: p1.saleId } })).toBe(0);

    const p2 = salePayload(sessionId, [{ productId: casquinha.id, quantity: 2, unitPriceCents: 300, totalCents: 600 }], { payments: [{ method: 'PIX', amountCents: 599 }] });
    const [r2] = await push(ctx, admin, [op(admin, 'sale.create', p2)]);
    expect(r2.status).toBe('REJECTED');

    // resultado rejeitado também é idempotente
    const operation = op(admin, 'sale.create', p2);
    const [a] = await push(ctx, admin, [operation]);
    const [b] = await push(ctx, admin, [operation]);
    expect(a.status).toBe('REJECTED');
    expect(b).toMatchObject({ status: 'REJECTED', duplicate: true });
  });

  it('preço diferente do atual → ACCEPTED + conflito PRICE_DIVERGENCE', async () => {
    const casquinha = cat.byName('Casquinha');
    const p = salePayload(sessionId, [{ productId: casquinha.id, quantity: 1, unitPriceCents: 250, totalCents: 250 }]);
    const [r] = await push(ctx, admin, [op(admin, 'sale.create', p)]);
    expect(r.status).toBe('ACCEPTED');
    expect(r.data.conflicts).toContain('PRICE_DIVERGENCE');
  });

  it('estoque negativo (HOLD_FOR_REVIEW) → movimento PENDING_REVIEW + conflito; resolve com ADD_ENTRY', async () => {
    const refri = cat.byName('Refrigerante lata');
    expect(await balance(ctx, refri.id)).toBe(0);
    const p = salePayload(sessionId, [{ productId: refri.id, quantity: 2, unitPriceCents: 600, totalCents: 1200 }]);
    const [r] = await push(ctx, admin, [op(admin, 'sale.create', p)]);
    expect(r.status).toBe('ACCEPTED'); // a venda sempre é aceita
    expect(r.data.conflicts).toContain('NEGATIVE_STOCK');
    const mov = await ctx.prisma.stockMovement.findFirstOrThrow({ where: { saleId: p.saleId } });
    expect(mov).toMatchObject({ status: 'PENDING_REVIEW', quantity: -2 });
    expect(await balance(ctx, refri.id)).toBe(0);

    const list = await ctx.http().get('/conflicts?status=OPEN').set(auth(admin)).expect(200);
    const c = list.body.find((x: { type: string; data: { saleId: string } }) => x.type === 'NEGATIVE_STOCK' && x.data.saleId === p.saleId);
    expect(c).toMatchObject({ status: 'OPEN', deviceCode: admin.deviceCode, userName: 'Dona Mimo' });
    expect(c.options.map((o: { key: string }) => o.key)).toEqual(['ADD_ENTRY', 'ACCEPT']);

    await ctx.http().post(`/conflicts/${c.id}/resolve`).set(auth(admin)).send({ option: 'ADD_ENTRY' }).expect(400); // falta quantity
    const res = await ctx.http().post(`/conflicts/${c.id}/resolve`).set(auth(admin)).send({ option: 'ADD_ENTRY', quantity: 12, note: 'Chegou fardo' }).expect(200);
    expect(res.body.status).toBe('RESOLVED');
    expect(await balance(ctx, refri.id)).toBe(10); // +12 −2
    const applied = await ctx.prisma.stockMovement.findUniqueOrThrow({ where: { id: mov.id } });
    expect(applied.status).toBe('APPLIED');
    await ctx.http().post(`/conflicts/${c.id}/resolve`).set(auth(admin)).send({ option: 'ACCEPT' }).expect(409);
  });

  it('desconto acima do limite sem aprovador válido → aceita + DISCOUNT_WITHOUT_APPROVAL', async () => {
    const created = await ctx
      .http()
      .post('/users')
      .set(auth(admin))
      .send({ name: 'Caixa Bia', email: 'bia@mimo.test', password: 'senha-bia-1', role: 'CASHIER' })
      .expect(201);
    const cashier = await login(ctx, 'bia@mimo.test', 'senha-bia-1');
    const cSession = await openSession(ctx, cashier, 5000);
    const casquinha = cat.byName('Casquinha');
    // 4 × 300 = 1200; 20% = 240 (> 10%)
    const p = salePayload(cSession, [{ productId: casquinha.id, quantity: 4, unitPriceCents: 300, totalCents: 1200 }], {
      discountCents: 240,
      discount: { type: 'PERCENT', value: 20, reason: 'cliente fiel', approverId: created.body.id /* caixa não aprova */ },
    });
    const [r] = await push(ctx, cashier, [op(cashier, 'sale.create', p)]);
    expect(r.status).toBe('ACCEPTED');
    expect(r.data.conflicts).toContain('DISCOUNT_WITHOUT_APPROVAL');

    // com aprovador gerente válido não gera conflito
    const p2 = salePayload(cSession, [{ productId: casquinha.id, quantity: 4, unitPriceCents: 300, totalCents: 1200 }], {
      discountCents: 240,
      discount: { type: 'PERCENT', value: 20, reason: 'cliente fiel', approverId: admin.userId },
    });
    const [r2] = await push(ctx, cashier, [op(cashier, 'sale.create', p2)]);
    expect(r2.data.conflicts).toEqual([]);

    // resolução REJECT marca o desconto como reprovado
    const list = await ctx.http().get('/conflicts?status=OPEN').set(auth(admin)).expect(200);
    const c = list.body.find((x: { type: string; data: { saleId: string } }) => x.type === 'DISCOUNT_WITHOUT_APPROVAL' && x.data.saleId === p.saleId);
    await ctx.http().post(`/conflicts/${c.id}/resolve`).set(auth(admin)).send({ option: 'REJECT' }).expect(200);
    const sale = await ctx.prisma.sale.findUniqueOrThrow({ where: { id: p.saleId } });
    expect(sale.discountReview).toBe('REJECTED');
  });

  it('sale.cancel gera estornos (REVERSAL, OUT financeiro, REFUND no caixa) e status CANCELLED', async () => {
    const water = cat.byName('Água mineral 500 ml');
    const before = await balance(ctx, water.id);
    const p = salePayload(sessionId, [{ productId: water.id, quantity: 2, unitPriceCents: 400, totalCents: 800 }], { payments: [{ method: 'CASH', amountCents: 800 }] });
    await push(ctx, admin, [op(admin, 'sale.create', p)]);
    expect(await balance(ctx, water.id)).toBe(before - 2);

    const [r] = await push(ctx, admin, [op(admin, 'sale.cancel', { saleId: p.saleId, reason: 'cliente desistiu', approverId: admin.userId })]);
    expect(r.status).toBe('ACCEPTED');
    const sale = await ctx.prisma.sale.findUniqueOrThrow({ where: { id: p.saleId } });
    expect(sale.status).toBe('CANCELLED');
    expect(await balance(ctx, water.id)).toBe(before);
    const reversal = await ctx.prisma.stockMovement.findFirstOrThrow({ where: { saleId: p.saleId, type: 'REVERSAL' } });
    expect(reversal.quantity).toBe(2);
    const out = await ctx.prisma.financialTransaction.findFirstOrThrow({ where: { saleId: p.saleId, direction: 'OUT' } });
    expect(out.amountCents).toBe(800);
    const refund = await ctx.prisma.cashMovement.findFirstOrThrow({ where: { saleId: p.saleId, type: 'REFUND' } });
    expect(refund.amountCents).toBe(800);

    const [again] = await push(ctx, admin, [op(admin, 'sale.cancel', { saleId: p.saleId, reason: 'x', approverId: admin.userId })]);
    expect(again.status).toBe('REJECTED');
  });

  it('venda em sessão fechada → aceita + SALE_ON_CLOSED_SESSION', async () => {
    const s2 = await openSession(ctx, admin, 0);
    const [closed] = await push(ctx, admin, [op(admin, 'cash.close', { sessionId: s2, countedCashCents: 0, checks: { pix: 0, debit: 0, credit: 0 } })]);
    expect(closed.status).toBe('ACCEPTED');
    const casquinha = cat.byName('Casquinha');
    const p = salePayload(s2, [{ productId: casquinha.id, quantity: 1, unitPriceCents: 300, totalCents: 300 }]);
    const [r] = await push(ctx, admin, [op(admin, 'sale.create', p)]);
    expect(r.status).toBe('ACCEPTED');
    expect(r.data.conflicts).toContain('SALE_ON_CLOSED_SESSION');
  });

  it('payload inválido → REJECTED com mensagem em pt-BR; operação de outro usuário inativo → REJECTED', async () => {
    const [r] = await push(ctx, admin, [op(admin, 'sale.create', { saleId: 'x' })]);
    expect(r.status).toBe('REJECTED');
    expect(r.error).toMatch(/Dados inválidos/);
    const [r2] = await push(ctx, admin, [op(admin, 'cash.open', { sessionId: randomUUID(), registerName: 'X', openingCents: 0 }, { userId: randomUUID() })]);
    expect(r2.status).toBe('REJECTED');
  });
});
