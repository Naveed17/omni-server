import { Controller, Get, Post, Delete, Body, Param, UseGuards } from '@nestjs/common';
import { PortalAuthGuard } from '../portal-auth/portal-auth';
import { LicenseService } from './license.service';
import { OmniposModuleFlags } from '../common/modules';

@Controller('api/admin/licenses')
@UseGuards(PortalAuthGuard)
export class AdminLicenseController {
  constructor(private readonly licenseService: LicenseService) {}

  @Get()
  async getAllLicenses() {
    const licenses = await this.licenseService.getAllLicenses();
    return { success: true, count: licenses.length, data: licenses };
  }

  @Post()
  async createLicense(
    @Body()
    body: {
      userName: string;
      whatsappNumber: string;
      maxDevices?: number;
      licenseType?: string;
      modules?: Partial<OmniposModuleFlags>;
      expiresAt?: string | null;
      adminUsername?: string;
      adminPassword?: string;
      businessProfiles?: string[];
    },
  ) {
    return await this.licenseService.createLicense(body);
  }

  @Post(':id/toggle')
  async toggleLicense(@Param('id') id: string) {
    return await this.licenseService.toggleLicense(id);
  }

  @Post(':id/modules')
  async updateModules(
    @Param('id') id: string,
    @Body() body: { modules?: Partial<OmniposModuleFlags>; businessProfiles?: string[] },
  ) {
    return await this.licenseService.updateModules(id, body.modules, body.businessProfiles);
  }

  @Post(':id/profiles')
  async updateProfiles(
    @Param('id') id: string,
    @Body('businessProfiles') businessProfiles: string[],
  ) {
    return await this.licenseService.updateProfiles(id, businessProfiles);
  }

  @Post(':id/admin-password')
  async resetAdminPassword(@Param('id') id: string, @Body('password') password: string) {
    return await this.licenseService.resetAdminPassword(id, password);
  }

  @Delete(':id/devices/:hwid')
  async removeDevice(
    @Param('id') id: string,
    @Param('hwid') hwid: string,
  ) {
    return await this.licenseService.removeDevice(id, hwid);
  }
}

@Controller('api/admin/overview')
@UseGuards(PortalAuthGuard)
export class AdminOverviewController {
  constructor(private readonly licenseService: LicenseService) {}

  @Get()
  async getOverview() {
    return await this.licenseService.getOverviewStats();
  }
}
