import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from './database/database.module';
import { LicenseModule } from './license/license.module';
import { BackupModule } from './backup/backup.module';
import { HealthController } from './health.controller';
import { CloudModule } from './cloud/cloud.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    LicenseModule,
    BackupModule,
    CloudModule,
  ],
  controllers: [
    HealthController,
  ],
})
export class AppModule {}
