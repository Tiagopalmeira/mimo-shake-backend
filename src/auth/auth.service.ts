import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Device } from '@prisma/client';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { config } from '../config';
import { forbidden, unauthorized } from '../common/errors';
import { hashPassword, verifyPassword } from '../common/password';
import { AuditService } from '../audit/audit.service';
import { isUniqueViolation, PrismaService } from '../prisma/prisma.service';
import { toUserDto } from '../users/user.dto';
import { AccessPayload } from './jwt-auth.guard';

export { hashPassword, verifyPassword };

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
/** Janela em que reapresentar o refresh token anterior (resposta perdida) continua a cadeia em vez de revogar tudo. */
export const REFRESH_REUSE_GRACE_MS = 3 * 60_000;

export function toDeviceDto(d: Device) {
  return {
    id: d.id,
    name: d.name,
    code: d.code,
    status: d.status,
    lastSeenAt: d.lastSeenAt ? d.lastSeenAt.toISOString() : null,
  };
}

export interface LoginInput {
  email: string;
  password: string;
  deviceName: string;
  deviceId?: string;
}

// Hash fixo para equalizar o tempo de resposta quando o e-mail não existe.
let dummyHash: Promise<string> | null = null;

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly audit: AuditService,
  ) {}

  async login(input: LoginInput, ip: string | null) {
    const email = input.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) {
      dummyHash ??= hashPassword('dummy-password-for-timing');
      await verifyPassword(await dummyHash, input.password);
      throw unauthorized('E-mail ou senha inválidos.', 'INVALID_CREDENTIALS');
    }
    const ok = await verifyPassword(user.passwordHash, input.password);
    if (!ok) throw unauthorized('E-mail ou senha inválidos.', 'INVALID_CREDENTIALS');
    if (!user.active) throw forbidden('Usuário inativo.', 'USER_INACTIVE');

    const device = await this.resolveDevice(input.deviceId, input.deviceName);
    if (device.status === 'REVOKED') throw forbidden('Este dispositivo foi revogado.', 'DEVICE_REVOKED');

    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    await this.prisma.device.update({ where: { id: device.id }, data: { lastSeenAt: new Date() } });
    const refreshToken = await this.issueRefreshToken(user.id, device.id);
    await this.audit.log({ userId: user.id, deviceId: device.id, action: 'auth.login', entity: 'user', entityId: user.id, ip });

    return {
      refreshToken,
      body: {
        accessToken: await this.signAccess(user.id, device.id),
        user: toUserDto(user),
        device: toDeviceDto({ ...device, lastSeenAt: new Date() }),
      },
    };
  }

  async refresh(rawToken: string | undefined) {
    if (!rawToken) throw unauthorized('Sessão expirada. Faça login novamente.', 'REFRESH_MISSING');
    const tokenHash = sha256(rawToken);
    const stored = await this.prisma.refreshToken.findUnique({ where: { tokenHash } });
    if (!stored) throw unauthorized('Sessão expirada. Faça login novamente.', 'REFRESH_INVALID');

    let current = stored;
    if (stored.revokedAt) {
      // A resposta da rotação anterior pode ter se perdido (rede caiu / timeout no meio do refresh) e o
      // navegador ficou com o cookie antigo. Dentro de uma janela curta, se o sucessor ainda não foi usado,
      // segue a cadeia a partir dele em vez de tratar como roubo — senão o operador seria deslogado à toa.
      const recent = !!stored.replacedById && Date.now() - stored.revokedAt.getTime() <= REFRESH_REUSE_GRACE_MS;
      const successor = recent ? await this.prisma.refreshToken.findUnique({ where: { id: stored.replacedById! } }) : null;
      if (successor && !successor.revokedAt && successor.expiresAt.getTime() >= Date.now()) {
        current = successor;
      } else {
        // Reuso de token já rotacionado: possível roubo — revoga a família (usuário + dispositivo).
        await this.prisma.refreshToken.updateMany({
          where: { userId: stored.userId, deviceId: stored.deviceId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        throw unauthorized('Sessão inválida. Faça login novamente.', 'REFRESH_REUSED');
      }
    }
    if (current.expiresAt.getTime() < Date.now()) throw unauthorized('Sessão expirada. Faça login novamente.', 'REFRESH_EXPIRED');

    const user = await this.prisma.user.findUnique({ where: { id: current.userId } });
    if (!user || !user.active) throw unauthorized('Usuário inativo.', 'USER_INACTIVE');
    if (current.deviceId) {
      const device = await this.prisma.device.findUnique({ where: { id: current.deviceId } });
      if (!device || device.status === 'REVOKED') throw forbidden('Este dispositivo foi revogado.', 'DEVICE_REVOKED');
    }

    // Rotação: revoga o atual (condicionalmente, contra corrida) e emite um novo.
    const newRaw = randomBytes(32).toString('base64url');
    const newId = randomUUID();
    const rotated = await this.prisma.$transaction(async (tx) => {
      const r = await tx.refreshToken.updateMany({
        where: { id: current.id, revokedAt: null },
        data: { revokedAt: new Date(), replacedById: newId },
      });
      if (r.count === 0) return false;
      await tx.refreshToken.create({
        data: {
          id: newId,
          userId: current.userId,
          deviceId: current.deviceId,
          tokenHash: sha256(newRaw),
          expiresAt: this.refreshExpiry(),
        },
      });
      return true;
    });
    if (!rotated) throw unauthorized('Sessão inválida. Faça login novamente.', 'REFRESH_REUSED');

    return {
      refreshToken: newRaw,
      body: { accessToken: await this.signAccess(user.id, current.deviceId), user: toUserDto(user) },
    };
  }

  async logout(rawToken: string | undefined): Promise<void> {
    if (!rawToken) return;
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash: sha256(rawToken), revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    return toUserDto(user);
  }

  private signAccess(userId: string, deviceId: string | null): Promise<string> {
    const payload: AccessPayload = { sub: userId, did: deviceId, typ: 'access' };
    return this.jwt.signAsync(payload, { secret: config().accessSecret, expiresIn: config().accessTtlSeconds });
  }

  private refreshExpiry(): Date {
    return new Date(Date.now() + config().refreshTtlDays * 86_400_000);
  }

  private async issueRefreshToken(userId: string, deviceId: string): Promise<string> {
    const raw = randomBytes(32).toString('base64url');
    await this.prisma.refreshToken.create({
      data: { userId, deviceId, tokenHash: sha256(raw), expiresAt: this.refreshExpiry() },
    });
    return raw;
  }

  private async resolveDevice(deviceId: string | undefined, deviceName: string): Promise<Device> {
    if (deviceId) {
      const existing = await this.prisma.device.findUnique({ where: { id: deviceId } });
      if (existing) return existing;
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const codes = await this.prisma.device.findMany({ select: { code: true } });
      const max = codes.reduce((m, c) => Math.max(m, Number.parseInt(c.code.replace(/\D/g, ''), 10) || 0), 0);
      const code = `T${String(max + 1).padStart(2, '0')}`;
      try {
        return await this.prisma.device.create({
          data: { id: deviceId ?? randomUUID(), name: deviceName, code, status: 'ACTIVE' },
        });
      } catch (e) {
        if (isUniqueViolation(e, 'code')) continue;
        if (deviceId && isUniqueViolation(e)) {
          const again = await this.prisma.device.findUnique({ where: { id: deviceId } });
          if (again) return again;
        }
        throw e;
      }
    }
    throw new Error('Não foi possível gerar o código do dispositivo.');
  }
}
