// Sobe um PostgreSQL descartável (embedded-postgres) e aplica as migrations.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export default async function globalSetup() {
  if (process.env.TEST_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  } else {
    const port = await freePort();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mimo-pg-'));
    const pg = new EmbeddedPostgres({
      databaseDir: dir,
      user: 'postgres',
      password: 'postgres',
      port,
      persistent: false,
      onLog: () => {},
      onError: () => {},
    });
    await pg.initialise();
    await pg.start();
    await pg.createDatabase('mimo_test');
    globalThis.__MIMO_PG__ = pg;
    process.env.DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${port}/mimo_test?schema=public`;
  }
  execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env } });
}
