const DEV_ACCESS_SECRET = 'dev-access-secret-change-me';
const DEV_REFRESH_SECRET = 'dev-refresh-secret-change-me';

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export interface AppConfig {
  isProduction: boolean;
  port: number;
  accessSecret: string;
  refreshSecret: string;
  accessTtlSeconds: number;
  refreshTtlDays: number;
  corsOrigins: string[];
  loginRateLimit: number;
  syncRateLimit: number;
}

let cached: AppConfig | null = null;

export function config(): AppConfig {
  if (cached) return cached;
  const isProduction = process.env.NODE_ENV === 'production';
  const accessSecret = process.env.JWT_ACCESS_SECRET || (isProduction ? '' : DEV_ACCESS_SECRET);
  const refreshSecret = process.env.JWT_REFRESH_SECRET || (isProduction ? '' : DEV_REFRESH_SECRET);
  if (!accessSecret || !refreshSecret) {
    throw new Error('JWT_ACCESS_SECRET e JWT_REFRESH_SECRET são obrigatórios em produção.');
  }
  cached = {
    isProduction,
    port: intEnv('PORT', 3000),
    accessSecret,
    refreshSecret,
    accessTtlSeconds: 15 * 60,
    refreshTtlDays: 30,
    corsOrigins: (process.env.CORS_ORIGIN ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    loginRateLimit: intEnv('LOGIN_RATE_LIMIT', 10),
    syncRateLimit: intEnv('SYNC_RATE_LIMIT', 120),
  };
  return cached;
}
