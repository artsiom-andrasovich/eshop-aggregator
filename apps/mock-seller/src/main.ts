import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { loadConfig } from './config';

async function bootstrap() {
  const config = loadConfig();
  const app = await NestFactory.create(AppModule);

  // No global prefix — the seller contract paths are served at the root.
  app.enableShutdownHooks();

  const swaggerConfig = new DocumentBuilder()
    .setTitle(`Mock Seller (${config.sellerId})`)
    .setDescription('A mock e-shop implementing the seller integration contract.')
    .setVersion('0.1')
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, document);

  await app.listen(config.port);
}
void bootstrap();
