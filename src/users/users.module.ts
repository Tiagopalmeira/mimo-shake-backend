import { Body, Controller, Get, Injectable, Module, Param, Patch, Post } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AuthUser, CurrentUser, RequirePermissions } from '../auth/auth.decorators';
import { hashPassword } from '../auth/auth.service';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { createPinVerifier } from '../common/pin';
import { UuidPipe, ZodPipe } from '../common/zod';
import { isUniqueViolation, PrismaService } from '../prisma/prisma.service';
import { toUserDto } from './user.dto';

const zPin = z.string().regex(/^\d{4,6}$/, 'PIN deve ter de 4 a 6 dígitos');
const zPassword = z
  .string()
  .max(200)
  .refine((v) => v.length >= 8, 'a senha deve ter ao menos 8 caracteres');
const zRole = z.nativeEnum(Role);

const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(200),
  password: zPassword,
  role: zRole,
  pin: zPin.optional().nullable(),
});

const updateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  role: zRole.optional(),
  active: z.boolean().optional(),
  password: zPassword.optional(),
  pin: zPin.optional().nullable(),
});

const pinData = (pin: string | null | undefined) => {
  if (pin === undefined) return {};
  if (pin === null) return { pinSalt: null, pinHash: null, pinIterations: null };
  const v = createPinVerifier(pin);
  return { pinSalt: v.salt, pinHash: v.hash, pinIterations: v.iterations };
};

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list() {
    const users = await this.prisma.user.findMany({ orderBy: [{ active: 'desc' }, { name: 'asc' }] });
    return users.map(toUserDto);
  }

  async create(input: z.infer<typeof createSchema>, actor: AuthUser) {
    if (input.role === 'ADMIN' && actor.role !== 'ADMIN')
      throw forbidden('Somente um administrador pode criar usuários administradores.', 'ADMIN_ONLY');
    try {
      const user = await this.prisma.user.create({
        data: {
          name: input.name,
          email: input.email.toLowerCase(),
          role: input.role,
          passwordHash: await hashPassword(input.password),
          ...pinData(input.pin),
        },
      });
      const dto = toUserDto(user);
      await this.audit.log({ userId: actor.id, deviceId: actor.deviceId, action: 'user.create', entity: 'user', entityId: user.id, after: dto, ip: actor.ip });
      return dto;
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('Já existe um usuário com este e-mail.', 'EMAIL_TAKEN');
      throw e;
    }
  }

  async update(id: string, input: z.infer<typeof updateSchema>, actor: AuthUser) {
    const current = await this.prisma.user.findUnique({ where: { id } });
    if (!current) throw notFound('Usuário não encontrado.');
    const actorIsAdmin = actor.role === 'ADMIN';
    const roleChanging = input.role !== undefined && input.role !== current.role;
    if (id === actor.id && input.active === false)
      throw forbidden('Você não pode desativar o próprio usuário.', 'SELF_DEACTIVATE');
    if (id === actor.id && roleChanging) throw forbidden('Você não pode alterar o próprio perfil.', 'SELF_ROLE_CHANGE');
    if (!actorIsAdmin) {
      if (current.role === 'ADMIN')
        throw forbidden('Somente um administrador pode alterar dados de um administrador.', 'ADMIN_ONLY');
      if (input.role === 'ADMIN')
        throw forbidden('Somente um administrador pode conceder o perfil de administrador.', 'ADMIN_ONLY');
    }
    if (current.role === 'ADMIN' && current.active && ((roleChanging && input.role !== 'ADMIN') || input.active === false)) {
      const admins = await this.prisma.user.count({ where: { role: 'ADMIN', active: true, id: { not: id } } });
      if (admins === 0) throw badRequest('É necessário manter ao menos um administrador ativo.', 'LAST_ADMIN');
    }

    const data: Prisma.UserUpdateInput = {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
      ...(input.password !== undefined ? { passwordHash: await hashPassword(input.password) } : {}),
      ...pinData(input.pin),
    };
    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.user.update({ where: { id }, data });
      if (input.active === false || input.password !== undefined) {
        await tx.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
      }
      return u;
    });
    const before = toUserDto(current);
    const after = toUserDto(updated);
    await this.audit.log({
      userId: actor.id,
      deviceId: actor.deviceId,
      action: 'user.update',
      entity: 'user',
      entityId: id,
      before,
      after: { ...after, passwordChanged: input.password !== undefined, pinChanged: input.pin !== undefined },
      ip: actor.ip,
    });
    return after;
  }
}

@Controller('users')
@RequirePermissions('users.manage')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  list() {
    return this.users.list();
  }

  @Post()
  create(@Body(new ZodPipe(createSchema)) body: z.infer<typeof createSchema>, @CurrentUser() actor: AuthUser) {
    return this.users.create(body, actor);
  }

  @Patch(':id')
  update(
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(updateSchema)) body: z.infer<typeof updateSchema>,
    @CurrentUser() actor: AuthUser,
  ) {
    return this.users.update(id, body, actor);
  }
}

@Module({ controllers: [UsersController], providers: [UsersService] })
export class UsersModule {}
