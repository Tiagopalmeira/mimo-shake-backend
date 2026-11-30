import { bootstrapDatabase } from '../src/bootstrap/seed-data';
import { RESET_TABLES, resetData } from '../src/reset-data';
import { addStock, auth, loadCatalog, login, op, openSession, push, setupApp, TestCtx } from './helpers';

describe('db:reset', () => {
  let ctx: TestCtx;

  beforeAll(async () => {
    ctx = await setupApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('cobre todas as tabelas, menos users, settings e migrações', async () => {
    const tables = await ctx.prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
    const expected = tables.map((t) => t.tablename).filter((t) => !['users', 'settings', '_prisma_migrations'].includes(t));
    expect([...RESET_TABLES].sort()).toEqual(expected.sort());
  });

  it('apaga tudo, mantém o ADMIN e as configurações, e não recria o catálogo', async () => {
    const admin = await login(ctx);
    const cat = await loadCatalog(ctx, admin);
    const sessionId = await openSession(ctx, admin);
    const water = cat.byName('Água mineral 500 ml');
    await addStock(ctx, admin, water.id, 10);
    await push(ctx, admin, [op(admin, 'cash.movement', { movementId: crypto.randomUUID(), sessionId, type: 'SUPRIMENTO', amountCents: 500, reason: 'Troco' })]);
    await ctx.http().post('/users').set(auth(admin)).send({ name: 'Caixa', email: 'caixa@mimo.test', password: 'senha-caixa-1', role: 'CASHIER' }).expect(201);
    await ctx.http().put('/settings').set(auth(admin)).send({ storeName: 'Loja X', negativeStockPolicy: 'ALLOW', discountApprovalPercent: 15, offlineSessionHours: 48 }).expect(200);

    const r = await resetData(ctx.prisma);
    expect(r).toEqual({ keptAdmins: ['admin@mimo.test'], removedUsers: 1 });

    for (const t of RESET_TABLES) {
      const [{ n }] = await ctx.prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*)::bigint AS n FROM "${t}"`);
      expect({ t, n: Number(n) }).toEqual({ t, n: 0 });
    }
    expect(await ctx.prisma.user.count()).toBe(1);
    expect((await ctx.prisma.settings.findUniqueOrThrow({ where: { id: 1 } })).storeName).toBe('Loja X');

    // Reinício do servidor: não recria o catálogo de exemplo.
    await bootstrapDatabase(ctx.prisma, process.env, { log: () => undefined, warn: () => undefined });
    expect(await ctx.prisma.product.count()).toBe(0);

    // O admin continua entrando (novo aparelho é criado).
    const again = await login(ctx);
    expect(again.deviceCode).toBe('T01');
    const products = await ctx.http().get('/products').set(auth(again)).expect(200);
    expect(products.body).toEqual([]);
  });
});
