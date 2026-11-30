import { Global, Injectable, Module, OnModuleDestroy } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

export type Tx = Prisma.TransactionClient;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  // Conexão preguiçosa: o app sobe mesmo com o banco indisponível (o /health não depende dele).
  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}

@Global()
@Module({ providers: [PrismaService], exports: [PrismaService] })
export class PrismaModule {}

export function isUniqueViolation(e: unknown, target?: string): boolean {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError) || e.code !== 'P2002') return false;
  if (!target) return true;
  const t = (e.meta as { target?: unknown } | undefined)?.target;
  return Array.isArray(t) ? t.some((x) => String(x).includes(target)) : String(t ?? '').includes(target);
}
