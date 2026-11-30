import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.factory';
import { bootstrapDatabase } from '../src/bootstrap/seed-data';
import { PrismaService } from '../src/prisma/prisma.service';

export const ADMIN = { email: 'admin@mimo.test', password: 'senha-admin-123' };

export interface TestCtx {
  app: INestApplication;
  prisma: PrismaService;
  http: () => ReturnType<typeof request>;
}

export async function setupApp(): Promise<TestCtx> {
  const app = await createApp({ logger: false });
  await app.init();
  const prisma = app.get(PrismaService);
  await resetDb(prisma);
  return { app, prisma, http: () => request(app.getHttpServer()) };
}

export async function resetDb(prisma: PrismaService): Promise<void> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} CASCADE`);
  await bootstrapDatabase(prisma, process.env, { log: () => undefined, warn: () => undefined });
}

export interface Session {
  token: string;
  cookie: string;
  userId: string;
  deviceId: string;
  deviceCode: string;
}

export async function login(ctx: TestCtx, email = ADMIN.email, password = ADMIN.password, deviceId?: string): Promise<Session> {
  const res = await ctx
    .http()
    .post('/auth/login')
    .send({ email, password, deviceName: 'Caixa teste', ...(deviceId ? { deviceId } : {}) })
    .expect(200);
  const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  const rt = setCookie.find((c) => c.startsWith('rt='))!;
  return {
    token: res.body.accessToken,
    cookie: rt.split(';')[0],
    userId: res.body.user.id,
    deviceId: res.body.device.id,
    deviceCode: res.body.device.code,
  };
}

export const auth = (s: Session) => ({ Authorization: `Bearer ${s.token}` });

export interface Catalog {
  byName: (name: string) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
  shakeVariant: (size: string, flavor: string) => { id: string; priceCents: number };
}

export async function loadCatalog(ctx: TestCtx, s: Session): Promise<Catalog> {
  const res = await ctx.http().get('/products').set(auth(s)).expect(200);
  const products = res.body as any[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  const byName = (name: string) => {
    const p = products.find((x) => x.name === name);
    if (!p) throw new Error(`produto ${name} não encontrado`);
    return p;
  };
  return {
    byName,
    shakeVariant: (size, flavor) => {
      const shake = byName('Milkshake');
      const sizeId = shake.sizes.find((x: { name: string }) => x.name === size).id;
      const flavorId = shake.flavors.find((x: { name: string }) => x.name === flavor).id;
      return shake.variants.find((v: { sizeId: string; flavorId: string }) => v.sizeId === sizeId && v.flavorId === flavorId);
    },
  };
}

export async function push(ctx: TestCtx, s: Session, operations: unknown[]) {
  const res = await ctx.http().post('/sync/push').set(auth(s)).send({ deviceId: s.deviceId, operations }).expect(200);
  return res.body.results as any[]; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export function op(s: Session, type: string, payload: Record<string, unknown>, extra: Partial<{ opId: string; userId: string; createdAt: string }> = {}) {
  return { opId: extra.opId ?? randomUUID(), type, createdAt: extra.createdAt ?? new Date().toISOString(), userId: extra.userId ?? s.userId, payload };
}

export async function openSession(ctx: TestCtx, s: Session, openingCents = 10000): Promise<string> {
  const sessionId = randomUUID();
  const [r] = await push(ctx, s, [op(s, 'cash.open', { sessionId, registerName: 'Caixa 1', openingCents })]);
  if (r.status !== 'ACCEPTED') throw new Error(JSON.stringify(r));
  return sessionId;
}

export async function addStock(ctx: TestCtx, s: Session, productId: string, quantity: number) {
  await ctx.http().post('/stock/movements').set(auth(s)).send({ id: randomUUID(), productId, type: 'MANUAL_IN', quantity }).expect(201);
}

export async function balance(ctx: TestCtx, productId: string): Promise<number> {
  const b = await ctx.prisma.stockBalance.findUnique({ where: { productId } });
  return b?.quantity ?? 0;
}

export interface SaleItemSpec {
  productId: string;
  variantId?: string | null;
  quantity: number;
  unitPriceCents: number;
  totalCents: number;
  description?: string;
}

export function salePayload(
  sessionId: string,
  items: SaleItemSpec[],
  opts: {
    discountCents?: number;
    discount?: Record<string, unknown> | null;
    payments?: { method: string; amountCents: number; receivedCents?: number; changeCents?: number }[];
    subtotalCents?: number;
    totalCents?: number;
  } = {},
) {
  const subtotal = opts.subtotalCents ?? items.reduce((a, i) => a + i.totalCents, 0);
  const discountCents = opts.discountCents ?? 0;
  const total = opts.totalCents ?? subtotal - discountCents;
  return {
    saleId: randomUUID(),
    sessionId,
    localNumber: 'T01-000001',
    items: items.map((i) => ({ itemId: randomUUID(), description: i.description ?? 'Item', variantId: i.variantId ?? null, ...i })),
    subtotalCents: subtotal,
    discountCents,
    totalCents: total,
    discount: opts.discount ?? null,
    payments: (opts.payments ?? [{ method: 'PIX', amountCents: total }]).map((p) => ({ paymentId: randomUUID(), ...p })),
  };
}
