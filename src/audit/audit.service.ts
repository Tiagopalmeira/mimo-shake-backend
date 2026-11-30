import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService, Tx } from '../prisma/prisma.service';

export interface AuditEntry {
  userId?: string | null;
  deviceId?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  ip?: string | null;
}

const json = (v: unknown) =>
  v === undefined || v === null ? Prisma.JsonNull : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue);

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async log(entry: AuditEntry, tx?: Tx): Promise<void> {
    const db = tx ?? this.prisma;
    await db.auditLog.create({
      data: {
        userId: entry.userId ?? null,
        deviceId: entry.deviceId ?? null,
        action: entry.action,
        entity: entry.entity,
        entityId: entry.entityId ?? null,
        before: json(entry.before),
        after: json(entry.after),
        ip: entry.ip ?? null,
      },
    });
  }

  async list(limit: number, entity?: string) {
    const logs = await this.prisma.auditLog.findMany({
      where: entity ? { entity } : undefined,
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    const userIds = [...new Set(logs.map((l) => l.userId).filter((x): x is string => !!x))];
    const deviceIds = [...new Set(logs.map((l) => l.deviceId).filter((x): x is string => !!x))];
    const [users, devices] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }),
      this.prisma.device.findMany({ where: { id: { in: deviceIds } }, select: { id: true, code: true } }),
    ]);
    const uName = new Map(users.map((u) => [u.id, u.name]));
    const dCode = new Map(devices.map((d) => [d.id, d.code]));
    return logs.map((l) => ({
      id: l.id,
      userName: l.userId ? uName.get(l.userId) ?? null : null,
      deviceCode: l.deviceId ? dCode.get(l.deviceId) ?? null : null,
      action: l.action,
      entity: l.entity,
      entityId: l.entityId,
      before: l.before,
      after: l.after,
      createdAt: l.createdAt.toISOString(),
    }));
  }
}
