import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { hashPassword } from '../common/password';
import { createPinVerifier } from '../common/pin';

interface Logger {
  log: (msg: string) => void;
  warn: (msg: string) => void;
}

const DEFAULT_SETTINGS = {
  storeName: 'Mimo Shake',
  negativeStockPolicy: 'HOLD_FOR_REVIEW' as const,
  discountApprovalPercent: 10,
  offlineSessionHours: 72,
};

/**
 * Inicialização idempotente: configurações padrão, administrador (só se não houver usuários)
 * e catálogo de exemplo — só na PRIMEIRA instalação (banco sem usuários) ou com `forceCatalog`
 * (`npm run seed`). Assim, depois de um `db:reset` o catálogo continua vazio até o dono cadastrar.
 */
export async function bootstrapDatabase(
  prisma: PrismaClient,
  env: NodeJS.ProcessEnv,
  logger: Logger,
  options: { forceCatalog?: boolean } = {},
): Promise<void> {
  await prisma.settings.upsert({ where: { id: 1 }, create: { id: 1, ...DEFAULT_SETTINGS }, update: {} });

  const firstInstall = (await prisma.user.count()) === 0;
  if (firstInstall) {
    const email = env.ADMIN_EMAIL?.trim().toLowerCase();
    const password = env.ADMIN_PASSWORD;
    if (!email || !password) {
      logger.warn('Nenhum usuário cadastrado e ADMIN_EMAIL/ADMIN_PASSWORD não definidos: administrador não criado.');
    } else {
      const pin = env.ADMIN_PIN?.trim();
      const verifier = pin && /^\d{4,6}$/.test(pin) ? createPinVerifier(pin) : null;
      if (pin && !verifier) logger.warn('ADMIN_PIN inválido (use 4 a 6 dígitos); administrador criado sem PIN.');
      await prisma.user.create({
        data: {
          name: env.ADMIN_NAME?.trim() || 'Administrador',
          email,
          role: 'ADMIN',
          passwordHash: await hashPassword(password),
          pinSalt: verifier?.salt ?? null,
          pinHash: verifier?.hash ?? null,
          pinIterations: verifier?.iterations ?? null,
        },
      });
      logger.log(`Administrador inicial criado (${email}).`);
    }
  }

  const [products, categories] = await Promise.all([prisma.product.count(), prisma.category.count()]);
  if (products === 0 && categories === 0 && (firstInstall || options.forceCatalog)) {
    await seedCatalog(prisma);
    logger.log('Catálogo inicial criado.');
  }
}

async function seedCatalog(prisma: PrismaClient): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const cat = async (name: string, sort: number) => (await tx.category.create({ data: { name, sort } })).id;
    const catSorvetes = await cat('Sorvetes', 1);
    const catMilkshakes = await cat('Milkshakes', 2);
    const catBebidas = await cat('Bebidas', 3);
    const catCasquinhas = await cat('Casquinhas', 4);
    const catInsumos = await cat('Insumos', 9);

    let sort = 0;
    const supply = async (name: string, unit: 'UN' | 'G' | 'ML', costCents: number, minStock: number) =>
      (
        await tx.product.create({
          data: { name, kind: 'SUPPLY', unit, costCents, minStock, trackStock: true, categoryId: catInsumos, sort: sort++ },
        })
      ).id;

    // custo: por UN, por kg (G) ou por L (ML)
    const copo200 = await supply('Copo 200 ml', 'UN', 25, 50);
    const copo300 = await supply('Copo 300 ml', 'UN', 30, 50);
    const copo500 = await supply('Copo 500 ml', 'UN', 40, 50);
    const copo700 = await supply('Copo 700 ml', 'UN', 50, 50);
    const tampa = await supply('Tampa', 'UN', 15, 100);
    const canudo = await supply('Canudo', 'UN', 5, 100);
    const leite = await supply('Leite integral', 'ML', 550, 5000);
    const baseChocolate = await supply('Sorvete base Chocolate', 'G', 2500, 2000);
    const baseMorango = await supply('Sorvete base Morango', 'G', 2400, 2000);
    const baseOvomaltine = await supply('Sorvete base Ovomaltine', 'G', 3000, 2000);
    const baseNutella = await supply('Sorvete base Nutella', 'G', 3500, 2000);
    const baseBaunilha = await supply('Sorvete base Baunilha', 'G', 2200, 2000);
    const selfService = await supply('Sorvete self-service', 'G', 2200, 5000);
    await supply('Granulado', 'G', 2000, 500);

    // Sorvete no peso
    const weight = await tx.product.create({
      data: {
        name: 'Sorvete no peso',
        kind: 'SELLABLE',
        saleType: 'WEIGHT',
        unit: 'G',
        priceCents: 2990,
        weightSupplyId: selfService,
        categoryId: catSorvetes,
        sort: 1,
      },
    });
    await tx.productVariant.create({ data: { productId: weight.id, sizeId: null, flavorId: null } });

    // Milkshake
    const shake = await tx.product.create({
      data: { name: 'Milkshake', kind: 'SELLABLE', saleType: 'UNIT', unit: 'UN', priceCents: 0, askFlavor: true, categoryId: catMilkshakes, sort: 2 },
    });
    const sizesDef: [string, number, string, number, number][] = [
      ['200 ml', 1200, copo200, 80, 100],
      ['300 ml', 1500, copo300, 120, 150],
      ['500 ml', 2000, copo500, 200, 250],
      ['700 ml', 2500, copo700, 280, 350],
    ];
    const sizes = [];
    for (const [i, [name, priceCents, cup, milk, iceCream]] of sizesDef.entries()) {
      const s = await tx.productSize.create({ data: { id: randomUUID(), productId: shake.id, name, priceCents, sort: i } });
      sizes.push({ id: s.id, cup, milk, iceCream });
    }
    const flavorsDef: [string, number, string][] = [
      ['Chocolate', 0, baseChocolate],
      ['Morango', 0, baseMorango],
      ['Ovomaltine', 0, baseOvomaltine],
      ['Nutella', 300, baseNutella],
      ['Baunilha', 0, baseBaunilha],
    ];
    const flavors = [];
    for (const [i, [name, extraCents, baseSupplyId]] of flavorsDef.entries()) {
      flavors.push(await tx.productFlavor.create({ data: { id: randomUUID(), productId: shake.id, name, extraCents, baseSupplyId, sort: i } }));
    }
    for (const s of sizes) {
      for (const f of flavors) await tx.productVariant.create({ data: { productId: shake.id, sizeId: s.id, flavorId: f.id } });
    }
    let rs = 0;
    const recipe = async (supplyId: string | null, quantities: Record<string, number>) =>
      tx.recipeItem.create({
        data: {
          productId: shake.id,
          supplyId,
          sort: rs++,
          quantities: { create: Object.entries(quantities).map(([key, quantity]) => ({ key, quantity })) },
        },
      });
    for (const s of sizes) await recipe(s.cup, { [s.id]: 1 });
    await recipe(tampa, { default: 1 });
    await recipe(canudo, { default: 1 });
    await recipe(leite, Object.fromEntries(sizes.map((s) => [s.id, s.milk])));
    await recipe(null, Object.fromEntries(sizes.map((s) => [s.id, s.iceCream])));

    // Unitários
    const unit = async (name: string, priceCents: number, costCents: number, trackStock: boolean, categoryId: string, s: number, minStock = 0) => {
      const p = await tx.product.create({
        data: { name, kind: 'SELLABLE', saleType: 'UNIT', unit: 'UN', priceCents, costCents, trackStock, minStock, categoryId, sort: s },
      });
      await tx.productVariant.create({ data: { productId: p.id, sizeId: null, flavorId: null } });
    };
    await unit('Água mineral 500 ml', 400, 150, true, catBebidas, 3, 12);
    await unit('Casquinha', 300, 80, false, catCasquinhas, 4);
    await unit('Refrigerante lata', 600, 300, true, catBebidas, 5, 12);
  });
}
