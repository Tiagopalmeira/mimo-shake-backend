import { Injectable } from '@nestjs/common';
import { ProductKind, SaleType, Unit } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import { zCents } from '../common/zod';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { FullProduct, PRODUCT_INCLUDE, toProductDto } from './product.mapper';

const zId = z.string().uuid();
const zNullableId = zId.nullable().optional();

export const productInputSchema = z.object({
  id: zId.optional(),
  name: z.string().trim().min(1).max(120),
  categoryId: zNullableId,
  kind: z.nativeEnum(ProductKind),
  saleType: z.nativeEnum(SaleType).default('UNIT'),
  unit: z.nativeEnum(Unit).default('UN'),
  priceCents: zCents.default(0),
  costCents: zCents.default(0),
  minStock: z.number().int().min(0).max(1_000_000_000).default(0),
  trackStock: z.boolean().default(false),
  weightSupplyId: zNullableId,
  askFlavor: z.boolean().default(false),
  active: z.boolean().default(true),
  sort: z.number().int().min(-100000).max(100000).default(0),
  sizes: z
    .array(
      z.object({
        id: zId.optional(),
        name: z.string().trim().min(1).max(60),
        priceCents: zCents,
        sort: z.number().int().default(0),
        active: z.boolean().default(true),
      }),
    )
    .max(30)
    .default([]),
  flavors: z
    .array(
      z.object({
        id: zId.optional(),
        name: z.string().trim().min(1).max(60),
        extraCents: zCents.default(0),
        baseSupplyId: zNullableId,
        sort: z.number().int().default(0),
        active: z.boolean().default(true),
      }),
    )
    .max(60)
    .default([]),
  variants: z
    .array(z.object({ sizeId: zId.nullable().optional(), flavorId: zId.nullable().optional(), active: z.boolean() }))
    .max(2000)
    .optional(),
  recipe: z
    .array(
      z.object({
        id: zId.optional(),
        supplyId: zId.nullable(),
        quantities: z.record(z.string().max(60), z.number().int().min(0).max(1_000_000)),
      }),
    )
    .max(50)
    .default([]),
});

export const productUpdateSchema = productInputSchema.extend({ version: z.number().int().min(1) });

export type ProductInput = z.infer<typeof productInputSchema>;

const PRICE_FIELDS = (p: ReturnType<typeof toProductDto>) => ({
  priceCents: p.priceCents,
  costCents: p.costCents,
  sizes: p.sizes.map((s) => ({ id: s.id, name: s.name, priceCents: s.priceCents })),
  flavors: p.flavors.map((f) => ({ id: f.id, name: f.name, extraCents: f.extraCents })),
});

@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(kind?: ProductKind) {
    const products = await this.prisma.product.findMany({
      where: kind ? { kind } : undefined,
      include: PRODUCT_INCLUDE,
      orderBy: [{ sort: 'asc' }, { name: 'asc' }],
    });
    return products.map(toProductDto);
  }

  async get(id: string) {
    const p = await this.prisma.product.findUnique({ where: { id }, include: PRODUCT_INCLUDE });
    if (!p) throw notFound('Produto não encontrado.');
    return toProductDto(p);
  }

  async create(input: ProductInput, actor: AuthUser) {
    const id = input.id ?? randomUUID();
    if (input.id && (await this.prisma.product.findUnique({ where: { id } }))) {
      throw conflict('Já existe um produto com este identificador.', 'DUPLICATE');
    }
    const normalized = this.normalize(input);
    await this.validateReferences(normalized, id);
    const product = await this.prisma.$transaction(async (tx) => {
      await tx.product.create({ data: { id, ...this.baseData(normalized) } });
      await this.syncChildren(tx, id, normalized, null);
      return tx.product.findUniqueOrThrow({ where: { id }, include: PRODUCT_INCLUDE });
    });
    const dto = toProductDto(product);
    await this.audit.log({ userId: actor.id, deviceId: actor.deviceId, action: 'product.create', entity: 'product', entityId: id, after: dto, ip: actor.ip });
    return dto;
  }

  async update(id: string, input: z.infer<typeof productUpdateSchema>, actor: AuthUser) {
    const existing = await this.prisma.product.findUnique({ where: { id }, include: PRODUCT_INCLUDE });
    if (!existing) throw notFound('Produto não encontrado.');
    if (existing.version !== input.version) {
      throw conflict('O produto foi alterado por outra pessoa. Revise a versão atual.', 'VERSION_CONFLICT', {
        current: toProductDto(existing),
      });
    }
    const normalized = this.normalize(input);
    await this.validateReferences(normalized, id);
    const product = await this.prisma.$transaction(async (tx) => {
      const r = await tx.product.updateMany({
        where: { id, version: input.version },
        data: { ...this.baseData(normalized), version: { increment: 1 } },
      });
      if (r.count === 0) throw conflict('O produto foi alterado por outra pessoa. Revise a versão atual.', 'VERSION_CONFLICT');
      await this.syncChildren(tx, id, normalized, existing);
      return tx.product.findUniqueOrThrow({ where: { id }, include: PRODUCT_INCLUDE });
    });
    const before = toProductDto(existing);
    const after = toProductDto(product);
    await this.audit.log({ userId: actor.id, deviceId: actor.deviceId, action: 'product.update', entity: 'product', entityId: id, before, after, ip: actor.ip });
    if (JSON.stringify(PRICE_FIELDS(before)) !== JSON.stringify(PRICE_FIELDS(after))) {
      await this.audit.log({
        userId: actor.id,
        deviceId: actor.deviceId,
        action: 'product.price_change',
        entity: 'product',
        entityId: id,
        before: PRICE_FIELDS(before),
        after: PRICE_FIELDS(after),
        ip: actor.ip,
      });
    }
    return after;
  }

  // ------------------------------------------------------------------ internos

  private normalize(input: ProductInput): ProductInput {
    const n: ProductInput = {
      ...input,
      sizes: input.sizes.map((s) => ({ ...s, id: s.id ?? randomUUID() })),
      flavors: input.flavors.map((f) => ({ ...f, id: f.id ?? randomUUID() })),
      recipe: input.recipe.map((r) => ({ ...r, id: r.id ?? randomUUID() })),
    };
    if (n.kind === 'SUPPLY') {
      n.saleType = 'UNIT';
      n.priceCents = 0;
      n.sizes = [];
      n.flavors = [];
      n.recipe = [];
      n.variants = undefined;
      n.weightSupplyId = null;
      n.askFlavor = false;
      n.trackStock = true;
    } else if (n.saleType === 'WEIGHT') {
      n.unit = 'G';
      n.sizes = [];
      n.flavors = [];
    }
    return n;
  }

  private baseData(n: ProductInput) {
    return {
      name: n.name,
      categoryId: n.categoryId ?? null,
      kind: n.kind,
      saleType: n.saleType,
      unit: n.unit,
      priceCents: n.priceCents,
      costCents: n.costCents,
      minStock: n.minStock,
      trackStock: n.trackStock,
      weightSupplyId: n.weightSupplyId ?? null,
      askFlavor: n.askFlavor,
      active: n.active,
      sort: n.sort,
    };
  }

  private async validateReferences(n: ProductInput, productId: string): Promise<void> {
    const dup = (ids: string[]) => new Set(ids).size !== ids.length;
    if (dup(n.sizes.map((s) => s.id!)) || dup(n.flavors.map((f) => f.id!)) || dup(n.recipe.map((r) => r.id!))) {
      throw badRequest('Identificadores repetidos em tamanhos, sabores ou ficha técnica.');
    }
    if (n.categoryId) {
      const c = await this.prisma.category.findUnique({ where: { id: n.categoryId } });
      if (!c) throw badRequest('Categoria não encontrada.', 'INVALID_CATEGORY');
    }
    const supplyIds = new Set<string>();
    if (n.weightSupplyId) supplyIds.add(n.weightSupplyId);
    n.flavors.forEach((f) => f.baseSupplyId && supplyIds.add(f.baseSupplyId));
    n.recipe.forEach((r) => r.supplyId && supplyIds.add(r.supplyId));
    if (supplyIds.has(productId)) throw badRequest('Um produto não pode ser insumo de si mesmo.');
    if (supplyIds.size) {
      const supplies = await this.prisma.product.findMany({ where: { id: { in: [...supplyIds] } }, select: { id: true, kind: true } });
      const bad = [...supplyIds].filter((sid) => !supplies.some((s) => s.id === sid && s.kind === 'SUPPLY'));
      if (bad.length) throw badRequest('Insumo inválido na ficha técnica, sabor ou peso (deve ser um produto do tipo insumo).', 'INVALID_SUPPLY');
    }
    if (n.recipe.some((r) => r.supplyId === null) && n.flavors.length === 0) {
      throw badRequest('A ficha técnica usa "sorvete do sabor", mas o produto não tem sabores.');
    }
    const validKeys = new Set(['default', ...n.sizes.map((s) => s.id!)]);
    for (const r of n.recipe) {
      for (const key of Object.keys(r.quantities)) {
        if (!validKeys.has(key)) throw badRequest('Quantidade da ficha técnica referencia um tamanho inexistente.', 'INVALID_RECIPE_KEY');
      }
    }
    // ids de filhos não podem pertencer a outro produto
    const [sizes, flavors, recipe] = await Promise.all([
      this.prisma.productSize.count({ where: { id: { in: n.sizes.map((s) => s.id!) }, productId: { not: productId } } }),
      this.prisma.productFlavor.count({ where: { id: { in: n.flavors.map((f) => f.id!) }, productId: { not: productId } } }),
      this.prisma.recipeItem.count({ where: { id: { in: n.recipe.map((r) => r.id!) }, productId: { not: productId } } }),
    ]);
    if (sizes + flavors + recipe > 0) throw badRequest('Identificador de tamanho, sabor ou ficha técnica já usado em outro produto.');
  }

  private async syncChildren(tx: Tx, productId: string, n: ProductInput, existing: FullProduct | null): Promise<void> {
    // Tamanhos
    const inSizeIds = new Set(n.sizes.map((s) => s.id!));
    for (const s of n.sizes) {
      const data = { name: s.name, priceCents: s.priceCents, sort: s.sort, active: s.active };
      if (existing?.sizes.some((e) => e.id === s.id)) await tx.productSize.update({ where: { id: s.id }, data });
      else await tx.productSize.create({ data: { id: s.id!, productId, ...data } });
    }
    for (const old of existing?.sizes ?? []) {
      if (inSizeIds.has(old.id)) continue;
      const used = await tx.saleItem.count({ where: { variant: { sizeId: old.id } } });
      if (used) await tx.productSize.update({ where: { id: old.id }, data: { active: false } });
      else {
        await tx.productVariant.deleteMany({ where: { sizeId: old.id } });
        await tx.productSize.delete({ where: { id: old.id } });
      }
    }
    // Sabores
    const inFlavorIds = new Set(n.flavors.map((f) => f.id!));
    for (const f of n.flavors) {
      const data = { name: f.name, extraCents: f.extraCents, baseSupplyId: f.baseSupplyId ?? null, sort: f.sort, active: f.active };
      if (existing?.flavors.some((e) => e.id === f.id)) await tx.productFlavor.update({ where: { id: f.id }, data });
      else await tx.productFlavor.create({ data: { id: f.id!, productId, ...data } });
    }
    for (const old of existing?.flavors ?? []) {
      if (inFlavorIds.has(old.id)) continue;
      const used = await tx.saleItem.count({ where: { variant: { flavorId: old.id } } });
      if (used) await tx.productFlavor.update({ where: { id: old.id }, data: { active: false } });
      else {
        await tx.productVariant.deleteMany({ where: { flavorId: old.id } });
        await tx.productFlavor.delete({ where: { id: old.id } });
      }
    }

    // Variantes: todas as combinações tamanho × sabor (ou uma única nula)
    const allSizes = await tx.productSize.findMany({ where: { productId }, select: { id: true } });
    const allFlavors = await tx.productFlavor.findMany({ where: { productId }, select: { id: true } });
    const sizeKeys: (string | null)[] = allSizes.length ? allSizes.map((s) => s.id) : [null];
    const flavorKeys: (string | null)[] = allFlavors.length ? allFlavors.map((f) => f.id) : [null];
    const key = (s: string | null | undefined, f: string | null | undefined) => `${s ?? ''}|${f ?? ''}`;
    const overrides = new Map((n.variants ?? []).map((v) => [key(v.sizeId, v.flavorId), v.active]));
    const currentVariants = await tx.productVariant.findMany({ where: { productId } });
    const byKey = new Map(currentVariants.map((v) => [key(v.sizeId, v.flavorId), v]));
    const wanted = new Set<string>();
    for (const s of sizeKeys) {
      for (const f of flavorKeys) {
        const k = key(s, f);
        wanted.add(k);
        const ex = byKey.get(k);
        const override = overrides.get(k);
        if (ex) {
          if (override !== undefined && override !== ex.active) await tx.productVariant.update({ where: { id: ex.id }, data: { active: override } });
        } else {
          await tx.productVariant.create({ data: { id: randomUUID(), productId, sizeId: s, flavorId: f, active: override ?? true } });
        }
      }
    }
    for (const v of currentVariants) {
      if (wanted.has(key(v.sizeId, v.flavorId))) continue;
      const used = await tx.saleItem.count({ where: { variantId: v.id } });
      if (used) await tx.productVariant.update({ where: { id: v.id }, data: { active: false } });
      else await tx.productVariant.delete({ where: { id: v.id } });
    }

    // Ficha técnica: substituída por completo
    await tx.recipeItem.deleteMany({ where: { productId } });
    let sort = 0;
    for (const r of n.recipe) {
      await tx.recipeItem.create({
        data: {
          id: r.id!,
          productId,
          supplyId: r.supplyId,
          sort: sort++,
          quantities: { create: Object.entries(r.quantities).map(([k, q]) => ({ key: k, quantity: q })) },
        },
      });
    }
  }
}
