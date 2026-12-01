import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.enableCors({ origin: true, credentials: true });
  // Sync pushes are batches of up to 500 rows (same limit as the Vercel entry, api/index.js)
  app.useBodyParser('json', { limit: '5mb' });

  const port = process.env.PORT || 4000;
  await app.listen(port);
  console.log(`[Omnipos Central Server] Running on http://localhost:${port}`);
}
bootstrap();
