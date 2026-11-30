import { Prisma } from '@prisma/client';

export const PRODUCT_INCLUDE = {
  sizes: { orderBy: [{ sort: 'asc' }, { name: 'asc' }] },
  flavors: { orderBy: [{ sort: 'asc' }, { name: 'asc' }] },
  variants: true,
  recipe: { include: { quantities: true }, orderBy: { sort: 'asc' } },
} satisfies Prisma.ProductInclude;

export type FullProduct = Prisma.ProductGetPayload<{ include: typeof PRODUCT_INCLUDE }>;

/** Preço atual de uma variante: tamanho (ou preço do produto) + acréscimo do sabor. */
export function variantPrice(p: FullProduct, sizeId: string | null, flavorId: string | null): number {
  const size = sizeId ? p.sizes.find((s) => s.id === sizeId) : undefined;
  const flavor = flavorId ? p.flavors.find((f) => f.id === flavorId) : undefined;
  return (size ? size.priceCents : p.priceCents) + (flavor ? flavor.extraCents : 0);
}

export function toProductDto(p: FullProduct) {
  const sizeOrder = new Map(p.sizes.map((s, i) => [s.id, i]));
  const flavorOrder = new Map(p.flavors.map((f, i) => [f.id, i]));
  const variants = [...p.variants].sort(
    (a, b) =>
      (sizeOrder.get(a.sizeId ?? '') ?? -1) - (sizeOrder.get(b.sizeId ?? '') ?? -1) ||
      (flavorOrder.get(a.flavorId ?? '') ?? -1) - (flavorOrder.get(b.flavorId ?? '') ?? -1),
  );
  return {
    id: p.id,
    name: p.name,
    categoryId: p.categoryId,
    kind: p.kind,
    saleType: p.saleType,
    unit: p.unit,
    priceCents: p.priceCents,
    costCents: p.costCents,
    minStock: p.minStock,
    trackStock: p.trackStock,
    weightSupplyId: p.weightSupplyId,
    askFlavor: p.askFlavor,
    active: p.active,
    sort: p.sort,
    version: p.version,
    updatedAt: p.updatedAt.toISOString(),
    sizes: p.sizes.map((s) => ({ id: s.id, name: s.name, priceCents: s.priceCents, sort: s.sort, active: s.active })),
    flavors: p.flavors.map((f) => ({
      id: f.id,
      name: f.name,
      extraCents: f.extraCents,
      baseSupplyId: f.baseSupplyId,
      sort: f.sort,
      active: f.active,
    })),
    variants: variants.map((v) => ({
      id: v.id,
      sizeId: v.sizeId,
      flavorId: v.flavorId,
      active: v.active,
      priceCents: variantPrice(p, v.sizeId, v.flavorId),
    })),
    recipe: p.recipe.map((r) => ({
      id: r.id,
      supplyId: r.supplyId,
      quantities: Object.fromEntries(r.quantities.map((q) => [q.key, q.quantity])),
    })),
  };
}

export type ProductDto = ReturnType<typeof toProductDto>;
