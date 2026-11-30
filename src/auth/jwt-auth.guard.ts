import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { config } from '../config';
import { forbidden, unauthorized } from '../common/errors';
import { Permission, permissionsOf } from '../common/permissions';
import { PrismaService } from '../prisma/prisma.service';
import { AuthedRequest, IS_PUBLIC, PERMISSIONS_ALL, PERMISSIONS_ANY } from './auth.decorators';

export interface AccessPayload {
  sub: string;
  did?: string | null;
  typ: 'access';
}

const LAST_SEEN_THROTTLE_MS = 60_000;

@Injectable()
export class JwtAuthGuard implements CanActivate {
  /** Evita escrever lastSeenAt a cada requisição (no máximo 1×/min por dispositivo). */
  private readonly lastSeenWrites = new Map<string, number>();

  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const header = req.headers.authorization ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) throw unauthorized('Token de acesso ausente.', 'TOKEN_MISSING');

    let payload: AccessPayload;
    try {
      payload = await this.jwt.verifyAsync<AccessPayload>(token, { secret: config().accessSecret });
    } catch {
      throw unauthorized('Sessão expirada ou token inválido.', 'TOKEN_INVALID');
    }
    if (payload.typ !== 'access') throw unauthorized('Token inválido.', 'TOKEN_INVALID');

    const [user, device] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: payload.sub } }),
      payload.did ? this.prisma.device.findUnique({ where: { id: payload.did } }) : Promise.resolve(null),
    ]);
    if (!user || !user.active) throw unauthorized('Usuário inativo ou inexistente.', 'USER_INACTIVE');
    if (device && device.status === 'REVOKED') throw forbidden('Este dispositivo foi revogado.', 'DEVICE_REVOKED');

    if (device) this.touchDevice(device.id, device.lastSeenAt);

    req.user = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      permissions: permissionsOf(user.role),
      active: user.active,
      deviceId: device?.id ?? null,
      deviceCode: device?.code ?? null,
      ip: req.ip ?? null,
    };

    const all = this.reflector.getAllAndOverride<Permission[] | undefined>(PERMISSIONS_ALL, targets);
    const any = this.reflector.getAllAndOverride<Permission[] | undefined>(PERMISSIONS_ANY, targets);
    const perms = req.user.permissions;
    if (all?.length && !all.every((p) => perms.includes(p))) throw forbidden();
    if (any?.length && !any.some((p) => perms.includes(p))) throw forbidden();
    return true;
  }

  private touchDevice(id: string, lastSeenAt: Date | null): void {
    const now = Date.now();
    const lastWrite = Math.max(this.lastSeenWrites.get(id) ?? 0, lastSeenAt?.getTime() ?? 0);
    if (now - lastWrite < LAST_SEEN_THROTTLE_MS) return;
    this.lastSeenWrites.set(id, now);
    this.prisma.device
      .update({ where: { id }, data: { lastSeenAt: new Date(now) } })
      .catch(() => undefined);
  }
}
