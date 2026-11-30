import { Controller, Get, Module, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermissions } from '../auth/auth.decorators';
import { businessDate, isValidDateString } from '../common/time';
import { ZodPipe } from '../common/zod';
import { ReportsService } from './reports.service';

const dashboardQuery = z.object({ period: z.enum(['today', 'week', 'month']).default('today') });
const dailyQuery = z.object({ date: z.string().refine(isValidDateString, 'data deve ser YYYY-MM-DD').optional() });

@Controller('reports')
@RequirePermissions('reports.view')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('dashboard')
  dashboard(@Query(new ZodPipe(dashboardQuery)) q: z.infer<typeof dashboardQuery>) {
    return this.reports.dashboard(q.period);
  }

  @Get('daily')
  daily(@Query(new ZodPipe(dailyQuery)) q: z.infer<typeof dailyQuery>) {
    return this.reports.daily(q.date ?? businessDate());
  }
}

@Module({ controllers: [ReportsController], providers: [ReportsService] })
export class ReportsModule {}
