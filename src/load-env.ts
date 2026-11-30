/** Carrega `.env` local, se existir (Node ≥ 20.12). Em produção (Render) as variáveis vêm do ambiente. */
import { existsSync } from 'node:fs';

if (existsSync('.env')) {
  try {
    (process as unknown as { loadEnvFile?: (path: string) => void }).loadEnvFile?.('.env');
  } catch {
    // ignora .env inválido; as variáveis do ambiente continuam valendo
  }
}
