import { auth, login, setupApp, TestCtx } from './helpers';

describe('Usuários — escalada de privilégio (só ADMIN mexe em ADMIN)', () => {
  let ctx: TestCtx;

  beforeAll(async () => {
    ctx = await setupApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('MANAGER não cria ADMIN, não promove ninguém (nem a si) e não edita ADMIN; ADMIN pode', async () => {
    const admin = await login(ctx);
    const mgr = await ctx
      .http()
      .post('/users')
      .set(auth(admin))
      .send({ name: 'Gerente', email: 'gerente@mimo.test', password: 'senha-ger-1', role: 'MANAGER' })
      .expect(201);
    const cashier = await ctx
      .http()
      .post('/users')
      .set(auth(admin))
      .send({ name: 'Caixa', email: 'caixa@mimo.test', password: 'senha-cx-12', role: 'CASHIER' })
      .expect(201);
    const manager = await login(ctx, 'gerente@mimo.test', 'senha-ger-1');

    // criar ADMIN → 403
    const c = await ctx
      .http()
      .post('/users')
      .set(auth(manager))
      .send({ name: 'Intruso', email: 'x@mimo.test', password: 'senha-123456', role: 'ADMIN' })
      .expect(403);
    expect(c.body).toMatchObject({ statusCode: 403, code: 'ADMIN_ONLY' });
    expect(c.body.message).toMatch(/administrador/);
    expect(await ctx.prisma.user.count({ where: { email: 'x@mimo.test' } })).toBe(0);

    // promover outro → 403; promover a si → 403
    await ctx.http().patch(`/users/${cashier.body.id}`).set(auth(manager)).send({ role: 'ADMIN' }).expect(403);
    const self = await ctx.http().patch(`/users/${mgr.body.id}`).set(auth(manager)).send({ role: 'ADMIN' }).expect(403);
    expect(self.body.message).toMatch(/próprio perfil/);
    expect((await ctx.prisma.user.findUnique({ where: { id: mgr.body.id } }))!.role).toBe('MANAGER');

    // editar/desativar/trocar senha/PIN de um ADMIN → 403
    for (const body of [{ name: 'X' }, { active: false }, { password: 'nova-senha-1' }, { pin: '1234' }, { role: 'CASHIER' }]) {
      await ctx.http().patch(`/users/${admin.userId}`).set(auth(manager)).send(body).expect(403);
    }

    // não desativa a si mesmo
    await ctx.http().patch(`/users/${mgr.body.id}`).set(auth(manager)).send({ active: false }).expect(403);

    // MANAGER continua podendo gerenciar não-admins
    await ctx.http().patch(`/users/${cashier.body.id}`).set(auth(manager)).send({ role: 'STOCK', name: 'Estoque' }).expect(200);
    await ctx
      .http()
      .post('/users')
      .set(auth(manager))
      .send({ name: 'Outro caixa', email: 'cx2@mimo.test', password: 'senha-cx-22', role: 'CASHIER' })
      .expect(201);

    // ADMIN pode promover e criar ADMIN
    await ctx.http().patch(`/users/${cashier.body.id}`).set(auth(admin)).send({ role: 'ADMIN' }).expect(200);
    await ctx
      .http()
      .post('/users')
      .set(auth(admin))
      .send({ name: 'Admin 3', email: 'adm3@mimo.test', password: 'senha-adm-3', role: 'ADMIN' })
      .expect(201);
  });

  it('ADMIN não altera o próprio perfil e o último ADMIN ativo não pode ser rebaixado/desativado', async () => {
    await ctx.prisma.user.updateMany({ where: { role: 'ADMIN', email: { not: 'admin@mimo.test' } }, data: { active: false } });
    const admin = await login(ctx);
    await ctx.http().patch(`/users/${admin.userId}`).set(auth(admin)).send({ role: 'MANAGER' }).expect(403);
    const other = await ctx.prisma.user.findFirstOrThrow({ where: { email: 'adm3@mimo.test' } });
    // reativar outro admin e tentar desativar o único restante via outro admin
    await ctx.http().patch(`/users/${other.id}`).set(auth(admin)).send({ active: true }).expect(200);
    const admin3 = await login(ctx, 'adm3@mimo.test', 'senha-adm-3');
    await ctx.http().patch(`/users/${admin.userId}`).set(auth(admin3)).send({ active: false }).expect(200);
    const last = await ctx.http().patch(`/users/${admin3.userId}`).set(auth(admin3)).send({ active: false }).expect(403);
    expect(last.body.code).toBe('SELF_DEACTIVATE');
    expect(await ctx.prisma.user.count({ where: { role: 'ADMIN', active: true } })).toBe(1);
  });

  it('senha de usuário exige 8 caracteres', async () => {
    const admin = await login(ctx, 'adm3@mimo.test', 'senha-adm-3');
    const r = await ctx
      .http()
      .post('/users')
      .set(auth(admin))
      .send({ name: 'Curta', email: 'curta@mimo.test', password: '1234567', role: 'CASHIER' })
      .expect(400);
    expect(r.body.message).toMatch(/8 caracteres/);
  });
});
