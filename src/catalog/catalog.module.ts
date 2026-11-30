import { Body, Controller, Get, Injectable, Module, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { Category, ProductKind } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AuthUser, CurrentUser, RequirePermissions } from '../auth/auth.decorators';
import { notFound } from '../common/errors';
import { UuidPipe, ZodPipe } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';
import { productInputSchema, ProductsService, productUpdateSchema } from './products.service';

export const toCategoryDto = (c: Category) => ({ id: c.id, name: c.name, sort: c.sort, active: c.active });

const categoryCreate = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(80),
  sort: z.number().int().min(-100000).max(100000).default(0),
});
const categoryUpdate = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  sort: z.number().int().min(-100000).max(100000).optional(),
  active: z.boolean().optional(),
});

@Injectable()
export class CategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list() {
    const cats = await this.prisma.category.findMany({ orderBy: [{ sort: 'asc' }, { name: 'asc' }] });
    return cats.map(toCategoryDto);
  }

  async create(input: z.infer<typeof categoryCreate>, actor: AuthUser) {
    if (input.id) {
      const existing = await this.prisma.category.findUnique({ where: { id: input.id } });
      if (existing) return toCategoryDto(existing); // reenvio idempotente
    }
    const c = await this.prisma.category.create({ data: { id: input.id ?? randomUUID(), name: input.name, sort: input.sort } });
    await this.audit.log({ userId: actor.id, deviceId: actor.deviceId, action: 'category.create', entity: 'category', entityId: c.id, after: toCategoryDto(c), ip: actor.ip });
    return toCategoryDto(c);
  }

  async update(id: string, input: z.infer<typeof categoryUpdate>, actor: AuthUser) {
    const before = await this.prisma.category.findUnique({ where: { id } });
    if (!before) throw notFound('Categoria não encontrada.');
    const c = await this.prisma.category.update({ where: { id }, data: input });
    await this.audit.log({ userId: actor.id, deviceId: actor.deviceId, action: 'category.update', entity: 'category', entityId: id, before: toCategoryDto(before), after: toCategoryDto(c), ip: actor.ip });
    return toCategoryDto(c);
  }
}

@Controller('categories')
export class CategoriesController {
  constructor(private readonly categories: CategoriesService) {}

  @Get()
  list() {
    return this.categories.list();
  }

  @Post()
  @RequirePermissions('catalog.manage')
  create(@Body(new ZodPipe(categoryCreate)) body: z.infer<typeof categoryCreate>, @CurrentUser() actor: AuthUser) {
    return this.categories.create(body, actor);
  }

  @Patch(':id')
  @RequirePermissions('catalog.manage')
  update(
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(categoryUpdate)) body: z.infer<typeof categoryUpdate>,
    @CurrentUser() actor: AuthUser,
  ) {
    return this.categories.update(id, body, actor);
  }
}

const listQuery = z.object({ kind: z.nativeEnum(ProductKind).optional() });

@Controller('products')
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

  @Get()
  list(@Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>) {
    return this.products.list(q.kind);
  }

  @Get(':id')
  get(@Param('id', new UuidPipe()) id: string) {
    return this.products.get(id);
  }

  @Post()
  @RequirePermissions('catalog.manage')
  create(@Body(new ZodPipe(productInputSchema)) body: z.infer<typeof productInputSchema>, @CurrentUser() actor: AuthUser) {
    return this.products.create(body, actor);
  }

  @Put(':id')
  @RequirePermissions('catalog.manage')
  update(
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(productUpdateSchema)) body: z.infer<typeof productUpdateSchema>,
    @CurrentUser() actor: AuthUser,
  ) {
    return this.products.update(id, body, actor);
  }
}

@Module({
  controllers: [CategoriesController, ProductsController],
  providers: [CategoriesService, ProductsService],
  exports: [CategoriesService, ProductsService],
})
export class CatalogModule {}
