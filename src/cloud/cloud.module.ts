import { Module } from '@nestjs/common';
import { LicenseModule } from '../license/license.module';
import { AdminService } from './admin.service';
import { CloudSchemaService } from './cloud-schema.service';
import { CloudAdminController, DevicesController, SyncController } from './cloud.controllers';
import { DeviceAuthGuard } from './device-auth.guard';
import { DevicesService } from './devices.service';
import { SyncService } from './sync.service';

/** Online features: device registry (3 roles), device auth, till sync and the owner's admin API. */
@Module({
  imports: [LicenseModule],
  controllers: [DevicesController, SyncController, CloudAdminController],
  providers: [CloudSchemaService, DeviceAuthGuard, DevicesService, SyncService, AdminService],
})
export class CloudModule {}
