import { Controller, Get, Module } from '@nestjs/common';
import { Public } from '../auth/auth.decorators';

@Controller('health')
export class HealthController {
  /** Barato e sem banco: usado como heartbeat pelos dispositivos e pelo health check do Render. */
  @Public()
  @Get()
  health() {
    return { ok: true, time: new Date().toISOString() };
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
