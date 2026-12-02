import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { AdminService } from './admin.service';
import { AllowPending, Cloud, CloudRoles, DeviceAuthGuard } from './device-auth.guard';
import { DevicesService, RegisterBody } from './devices.service';
import { AckResult, PushChange, SyncService } from './sync.service';
import type { CloudAuth } from './cloud.types';

@Controller('api/v1/devices')
export class DevicesController {
  constructor(private readonly devices: DevicesService) {}

  @Post('register')
  @HttpCode(200)
  register(@Body() body: RegisterBody) {
    return this.devices.register(body || {});
  }

  @Post('lookup')
  @HttpCode(200)
  lookup(@Body() body: { licenseKey?: string; fingerprint?: string }) {
    return this.devices.lookup(body || {});
  }

  @Get('me')
  @UseGuards(DeviceAuthGuard)
  @AllowPending()
  me(@Cloud() auth: CloudAuth) {
    return this.devices.me(auth);
  }
}

/** The till (cashier-desktop): pushes its rows up, pulls admin commands down. */
@Controller('api/v1/sync')
@UseGuards(DeviceAuthGuard)
@CloudRoles('cashier-desktop')
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  @Post('push')
  @HttpCode(200)
  push(@Cloud() auth: CloudAuth, @Body('changes') changes: PushChange[]) {
    return this.sync.push(auth, changes);
  }

  @Get('commands')
  commands(@Cloud() auth: CloudAuth, @Query('limit') limit?: string) {
    return this.sync.pendingCommands(auth, Number(limit));
  }

  @Post('commands/ack')
  @HttpCode(200)
  ack(@Cloud() auth: CloudAuth, @Body('results') results: AckResult[]) {
    return this.sync.ack(auth, results);
  }
}

/** The owner's devices (admin-desktop, admin-mobile). */
@Controller('api/v1/admin')
@UseGuards(DeviceAuthGuard)
@CloudRoles('admin-desktop', 'admin-mobile')
export class CloudAdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly devices: DevicesService,
  ) {}

  @Get('devices')
  listDevices(@Cloud() auth: CloudAuth) {
    return this.devices.list(auth);
  }

  @Post('devices/:id/approve')
  @HttpCode(200)
  approve(@Cloud() auth: CloudAuth, @Param('id') id: string) {
    return this.devices.approve(auth, id);
  }

  @Post('devices/:id/revoke')
  @HttpCode(200)
  revoke(@Cloud() auth: CloudAuth, @Param('id') id: string) {
    return this.devices.revoke(auth, id);
  }

  @Get('records')
  records(@Cloud() auth: CloudAuth, @Query('entity') entity?: string, @Query('after') after?: string, @Query('limit') limit?: string) {
    return this.admin.records(auth, entity, after, limit);
  }

  @Get('products')
  products(@Cloud() auth: CloudAuth, @Query('q') q?: string, @Query('limit') limit?: string, @Query('offset') offset?: string) {
    return this.admin.products(auth, q, limit, offset);
  }

  @Get('summary/daily')
  daily(@Cloud() auth: CloudAuth, @Query('date') date?: string) {
    return this.admin.daily(auth, date);
  }

  @Get('summary/range')
  range(@Cloud() auth: CloudAuth, @Query('from') from?: string, @Query('to') to?: string) {
    return this.admin.range(auth, from, to);
  }

  @Get('activity')
  activity(@Cloud() auth: CloudAuth, @Query('after') after?: string, @Query('limit') limit?: string) {
    return this.admin.activity(auth, after, limit);
  }

  @Post('commands')
  @HttpCode(200)
  createCommand(@Cloud() auth: CloudAuth, @Body() body: { id?: string; type?: string; payload?: any }) {
    return this.admin.createCommand(auth, body || {});
  }

  @Get('commands')
  commands(@Cloud() auth: CloudAuth, @Query('status') status?: string, @Query('limit') limit?: string) {
    return this.admin.commands(auth, status, limit);
  }
}
