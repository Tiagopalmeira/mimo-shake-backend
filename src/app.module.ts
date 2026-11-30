import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { BootstrapModule } from './bootstrap/bootstrap.module';
import { CashModule } from './cash/cash.module';
import { CatalogModule } from './catalog/catalog.module';
import { AllExceptionsFilter } from './common/http-exception.filter';
import { ConflictsModule } from './conflicts/conflicts.module';
import { HealthModule } from './health/health.module';
import { PayablesModule } from './payables/payables.module';
import { PrismaModule } from './prisma/prisma.service';
import { ReportsModule } from './reports/reports.module';
import { SalesModule } from './sales/sales.module';
import { SettingsModule } from './settings/settings.module';
import { StockModule } from './stock/stock.module';
import { SyncModule } from './sync/sync.module';
import { UsersModule } from './users/users.module';

@Module({
  imports: [
    // Limites aplicados por rota (login, refresh e sync) via ThrottlerGuard.
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 1000 }]),
    PrismaModule,
    AuditModule,
    SettingsModule,
    AuthModule,
    HealthModule,
    UsersModule,
    CatalogModule,
    StockModule,
    CashModule,
    SalesModule,
    SyncModule,
    ConflictsModule,
    PayablesModule,
    ReportsModule,
    BootstrapModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}
