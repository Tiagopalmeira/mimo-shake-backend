import { auth, login, setupApp, TestCtx } from './helpers';

describe('Auth, health e permissões', () => {
  let ctx: TestCtx;

  beforeAll(async () => {
    ctx = await setupApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('GET /health é público', async () => {
    const res = await ctx.http().get('/health').expect(200);
    expect(res.body.ok).toBe(true);
    expect(typeof res.body.time).toBe('string');
  });

  it('login devolve token, usuário, dispositivo e cookie rt httpOnly em /auth', async () => {
    const res = await ctx.http().post('/auth/login').send({ email: 'admin@mimo.test', password: 'senha-admin-123', deviceName: 'Caixa 1' }).expect(200);
    expect(res.body.accessToken).toEqual(expect.any(String));
    expect(res.body.user).toMatchObject({ email: 'admin@mimo.test', role: 'ADMIN', active: true });
    expect(res.body.user.permissions).toContain('settings.manage');
    expect(res.body.user.passwordHash).toBeUndefined();
    expect(res.body.device).toMatchObject({ code: 'T01', status: 'ACTIVE' });
    const cookie = ([] as string[]).concat(res.headers['set-cookie']).find((c) => c.startsWith('rt='))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Path=\/auth/);
    expect(cookie).toMatch(/SameSite=Lax/i);

    // mesmo deviceId é reutilizado
    const again = await ctx
      .http()
      .post('/auth/login')
      .send({ email: 'admin@mimo.test', password: 'senha-admin-123', deviceName: 'Caixa 1', deviceId: res.body.device.id })
      .expect(200);
    expect(again.body.device.code).toBe('T01');
  });

  it('senha errada → 401 com mensagem em pt-BR', async () => {
    const res = await ctx.http().post('/auth/login').send({ email: 'admin@mimo.test', password: 'errada', deviceName: 'X' }).expect(401);
    expect(res.body).toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
    expect(res.body.message).toMatch(/senha/i);
  });

  it('refresh rotaciona o token; reuso do antigo é rejeitado', async () => {
    const s = await login(ctx);
    const r1 = await ctx.http().post('/auth/refresh').set('Cookie', s.cookie).expect(200);
    expect(r1.body.accessToken).toEqual(expect.any(String));
    expect(r1.body.user.email).toBe('admin@mimo.test');
    const newCookie = ([] as string[]).concat(r1.headers['set-cookie']).find((c) => c.startsWith('rt='))!.split(';')[0];
    expect(newCookie).not.toBe(s.cookie);

    await ctx.http().get('/auth/me').set({ Authorization: `Bearer ${r1.body.accessToken}` }).expect(200);
    // o novo token é usado (cadeia avança) …
    const r2 = await ctx.http().post('/auth/refresh').set('Cookie', newCookie).expect(200);
    const cookie3 = ([] as string[]).concat(r2.headers['set-cookie']).find((c) => c.startsWith('rt='))!.split(';')[0];
    // … e depois alguém reapresenta o cookie antigo → 401 e revoga a família
    const reused = await ctx.http().post('/auth/refresh').set('Cookie', s.cookie).expect(401);
    expect(reused.body.code).toBe('REFRESH_REUSED');
    await ctx.http().post('/auth/refresh').set('Cookie', cookie3).expect(401);
  });

  it('resposta do refresh perdida (rede caiu): reapresentar o cookie anterior logo depois NÃO derruba a sessão', async () => {
    const s = await login(ctx);
    // 1ª rotação: o servidor girou o token, mas o aparelho nunca recebeu o Set-Cookie
    await ctx.http().post('/auth/refresh').set('Cookie', s.cookie).expect(200);
    // o aparelho tenta de novo com o cookie que ainda tem → continua a cadeia
    const retry = await ctx.http().post('/auth/refresh').set('Cookie', s.cookie).expect(200);
    expect(retry.body.accessToken).toEqual(expect.any(String));
    const next = ([] as string[]).concat(retry.headers['set-cookie']).find((c) => c.startsWith('rt='))!.split(';')[0];
    await ctx.http().post('/auth/refresh').set('Cookie', next).expect(200);
    // fora da janela de tolerância é tratado como reuso
    await ctx.prisma.refreshToken.updateMany({ where: { userId: s.userId, deviceId: s.deviceId, revokedAt: { not: null } }, data: { revokedAt: new Date(Date.now() - 10 * 60_000) } });
    await ctx.http().post('/auth/refresh').set('Cookie', s.cookie).expect(401);
  });

  it('logout revoga o refresh token', async () => {
    const s = await login(ctx);
    await ctx.http().post('/auth/logout').set('Cookie', s.cookie).expect(204);
    await ctx.http().post('/auth/refresh').set('Cookie', s.cookie).expect(401);
  });

  it('sem token → 401; erros padrão no formato do contrato em pt-BR', async () => {
    await ctx.http().get('/auth/me').expect(401);
    const nf = await ctx.http().get('/rota-inexistente').expect(404);
    expect(nf.body).toEqual({ statusCode: 404, message: 'Recurso não encontrado.' });
    const bad = await ctx.http().post('/auth/login').set('Content-Type', 'application/json').send('{ruim').expect(400);
    expect(bad.body).toEqual({ statusCode: 400, message: 'Requisição inválida.' });
    const invalid = await ctx.http().post('/auth/login').send({ email: 'x', password: '' }).expect(400);
    expect(invalid.body).toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR', message: expect.stringMatching(/^Dados inválidos/) });
  });

  it('CASHIER não acessa users.manage (403); ADMIN cria usuário com PIN', async () => {
    const admin = await login(ctx);
    const created = await ctx
      .http()
      .post('/users')
      .set(auth(admin))
      .send({ name: 'Caixa Ana', email: 'ana@mimo.test', password: 'senha-ana-1', role: 'CASHIER', pin: '4321' })
      .expect(201);
    expect(created.body).toMatchObject({ role: 'CASHIER', active: true });
    expect(created.body.permissions).toEqual(['sale.create', 'sale.discount', 'cash.open', 'cash.movement', 'cash.close', 'stock.view']);
    expect(JSON.stringify(created.body)).not.toMatch(/pinHash|passwordHash/);

    const cashier = await login(ctx, 'ana@mimo.test', 'senha-ana-1');
    const denied = await ctx.http().get('/users').set(auth(cashier)).expect(403);
    expect(denied.body.statusCode).toBe(403);
    await ctx.http().put('/settings').set(auth(cashier)).send({ storeName: 'X' }).expect(403);
    await ctx.http().get('/settings').set(auth(cashier)).expect(200);

    // e-mail duplicado → 409
    await ctx.http().post('/users').set(auth(admin)).send({ name: 'Outra', email: 'ana@mimo.test', password: 'senha-123', role: 'STOCK' }).expect(409);

    // pull expõe o verificador PBKDF2 do PIN para validação offline
    const pull = await ctx.http().get('/sync/pull').set(auth(cashier)).expect(200);
    const ana = pull.body.approvers.find((a: { name: string }) => a.name === 'Caixa Ana');
    expect(ana.pin).toMatchObject({ iterations: 100000, salt: expect.any(String), hash: expect.any(String) });
    expect(pull.body.settings).toMatchObject({ storeName: 'Mimo Shake', negativeStockPolicy: 'HOLD_FOR_REVIEW', discountApprovalPercent: 10, offlineSessionHours: 72 });
    expect(pull.body.products.length).toBeGreaterThan(5);
    expect(pull.body.openSession).toBeNull();

    // auditoria registrou a criação
    const audit = await ctx.http().get('/audit?entity=user').set(auth(admin)).expect(200);
    expect(audit.body.some((a: { action: string }) => a.action === 'user.create')).toBe(true);
  });

  it('dispositivo revogado → 403 DEVICE_REVOKED', async () => {
    const admin = await login(ctx);
    const other = await login(ctx);
    await ctx.http().patch(`/sync/devices/${other.deviceId}`).set(auth(admin)).send({ status: 'REVOKED' }).expect(200);
    const res = await ctx.http().get('/auth/me').set(auth(other)).expect(403);
    expect(res.body.code).toBe('DEVICE_REVOKED');
    const relog = await ctx
      .http()
      .post('/auth/login')
      .send({ email: 'admin@mimo.test', password: 'senha-admin-123', deviceName: 'X', deviceId: other.deviceId })
      .expect(403);
    expect(relog.body.code).toBe('DEVICE_REVOKED');
  });
});
