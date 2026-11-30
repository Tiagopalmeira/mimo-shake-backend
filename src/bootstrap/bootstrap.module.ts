import { Injectable, Logger, Module, OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { bootstrapDatabase } from './seed-data';

@Injectable()
export class BootstrapService implements OnApplicationBootstrap {
  private readonly logger = new Logger('Bootstrap');

  constructor(private readonly prisma: PrismaService) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.SKIP_BOOTSTRAP === '1') return;
    try {
      await bootstrapDatabase(this.prisma, process.env, this.logger);
    } catch (e) {
      // Não derruba a API (o /health continua respondendo); o erro fica no log.
      this.logger.error(`Falha na inicialização do banco: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

@Module({ providers: [BootstrapService] })
export class BootstrapModule {}
