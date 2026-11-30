import { Module } from '@nestjs/common';
import { StockModule } from '../stock/stock.module';
import { SalesService } from './sales.service';

@Module({ imports: [StockModule], providers: [SalesService], exports: [SalesService] })
export class SalesModule {}
