export default async function globalTeardown() {
  const pg = globalThis.__MIMO_PG__;
  if (pg) await pg.stop();
}
