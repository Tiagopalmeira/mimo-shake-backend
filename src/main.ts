import './load-env';
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { createApp } from './app.factory';
import { config } from './config';

async function main(): Promise<void> {
  const app = await createApp();
  const port = config().port;
  await app.listen(port, '0.0.0.0');
  Logger.log(`Mimo Shake API ouvindo na porta ${port}`, 'Bootstrap');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
