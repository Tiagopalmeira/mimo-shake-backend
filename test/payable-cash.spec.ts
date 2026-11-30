import { randomUUID } from 'node:crypto';
import { auth, login, op, openSession, push, Session, setupApp, TestCtx } from './helpers';

describe('Conta paga com "Dinheiro do caixa" sai da gaveta', () => {
  let ctx: TestCtx;
  let admin: Session;
  let installmentId: string;

  beforeAll(async () => {
    ctx = await setupApp();
    admin = await login(ctx);
    const res = await ctx
      .http()
      .post('/payables')
      .set(auth(admin))
      .send({ id: randomUUID(), supplierName: 'Gás Bom', description: 'Botijão', totalCents: 12000, firstDueDate: '2026-12-10', installments: 1 })
      .expect(201);
    installmentId = res.body[0].id;
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('sem caixa aberto no aparelho → 400 NO_OPEN_CASH_SESSION em pt-BR, nada é gravado', async () => {
    const r = await ctx
      .http()
      .post(`/payables/installments/${installmentId}/payments`)
      .set(auth(admin))
      .send({ paymentId: randomUUID(), amountCents: 5000, feesCents: 0, method: 'CASH' })
      .expect(400);
    expect(r.body.code).toBe('NO_OPEN_CASH_SESSION');
    expect(r.body.message).toMatch(/Abra o caixa ou escolha outra forma de pagamento/);
    expect(await ctx.prisma.installmentPayment.count()).toBe(0);
    expect(await ctx.prisma.financialTransaction.count({ where: { origin: 'PAYABLE' } })).toBe(0);
  });

  it('com caixa aberto: movimento PAYABLE_PAYMENT na sessão, esperado desconta, aparece na lista e fecha sem diferença', async () => {
    const sessionId = await openSession(ctx, admin, 20000);
    await ctx
      .http()
      .post(`/payables/installments/${installmentId}/payments`)
      .set(auth(admin))
      .send({ paymentId: randomUUID(), amountCents: 5000, feesCents: 0, method: 'CASH' })
      .expect(201);

    const sum = await ctx.http().get(`/cash/sessions/${sessionId}/summary`).set(auth(admin)).expect(200);
    expect(sum.body.expectedCashCents).toBe(15000);
    const mv = sum.body.movements.find((m: { type: string }) => m.type === 'PAYABLE_PAYMENT');
    expect(mv).toMatchObject({ amountCents: 5000, reason: expect.stringMatching(/^Pagamento de conta: Botijão/) });

    // PIX não mexe na gaveta
    await ctx
      .http()
      .post(`/payables/installments/${installmentId}/payments`)
      .set(auth(admin))
      .send({ paymentId: randomUUID(), amountCents: 1000, feesCents: 0, method: 'PIX' })
      .expect(201);
    expect(await ctx.prisma.cashMovement.count({ where: { sessionId, type: 'PAYABLE_PAYMENT' } })).toBe(1);

    // fechamento contando o dinheiro real (20000 − 5000) não acusa falta
    const [closed] = await push(ctx, admin, [op(admin, 'cash.close', { sessionId, countedCashCents: 15000, checks: {} })]);
    expect(closed.status).toBe('ACCEPTED');
    expect(closed.data.session).toMatchObject({ expectedCashCents: 15000, differenceCents: 0 });

    // sessionId explícito de sessão fechada → rejeitado
    await ctx
      .http()
      .post(`/payables/installments/${installmentId}/payments`)
      .set(auth(admin))
      .send({ paymentId: randomUUID(), amountCents: 100, feesCents: 0, method: 'CASH', sessionId })
      .expect(400);
  });
});
