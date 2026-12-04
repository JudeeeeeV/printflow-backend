import {
  Controller,
  Post,
  Body,
  Get,
  Param,
  ParseUUIDPipe,
  UseGuards,
  Req,
  Res,
  UseInterceptors,
} from '@nestjs/common';
import type { Response } from 'express';
import { AdminService } from './admin.service';
import { AdminAuthGuard } from '../iam/guards/admin-auth.guard';
import { RequireAdminToken } from '../iam/decorators/admin-token.decorator';
import { AdminLoginDto } from './dto/admin-login.dto';
import { TotpDto } from './dto/totp.dto';
import { AddAdminDto } from './dto/add-admin.dto';
import { VerifyShopDto } from './dto/verify-shop.dto';
import { DisputeDecisionDto } from './dto/dispute-decision.dto';
import { Throttle } from '@nestjs/throttler';
import {
  clearAdminCookies,
  setAdminAccessCookie,
  setAdminTempCookie,
} from '../auth/auth-cookies';
import { AdminAuditInterceptor } from './admin-audit.interceptor';
import {
  adminAuditContext,
  AuditAdminAction,
  type AdminAuditRequest,
} from './admin-audit';

type AdminRequest = AdminAuditRequest & { user: { sub: string; jti: string } };

@Controller('admin')
@UseInterceptors(AdminAuditInterceptor)
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  @Post('auth/login')
  @AuditAdminAction('ADMIN_PASSWORD_CHECK', 'admin')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async login(
    @Body() body: AdminLoginDto,
    @Req() request: AdminAuditRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.adminService.login(
      body.email,
      body.password,
      adminAuditContext(request),
    );
    setAdminTempCookie(response, result.temp_token);
    return result.requires_setup
      ? {
          requires_setup: true,
          qr_code_url: result.qr_code_url,
          secret: result.secret,
        }
      : { requires_2fa: true };
  }

  @Post('auth/setup-2fa')
  @AuditAdminAction('ADMIN_2FA_ENROLL', 'admin')
  @UseGuards(AdminAuthGuard)
  @RequireAdminToken('admin-temp')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async setup2fa(
    @Body() body: TotpDto,
    @Req() req: AdminRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.adminService.setup2FA(
      req.user.sub,
      body.token,
      req.user.jti,
      adminAuditContext(req),
    );
    setAdminAccessCookie(response, result.access_token);
    return { success: true };
  }

  @Post('auth/verify-2fa')
  @AuditAdminAction('ADMIN_2FA_VERIFY', 'admin')
  @UseGuards(AdminAuthGuard)
  @RequireAdminToken('admin-temp')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async verify2fa(
    @Body() body: TotpDto,
    @Req() req: AdminRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.adminService.verify2FA(
      req.user.sub,
      body.token,
      req.user.jti,
      adminAuditContext(req),
    );
    setAdminAccessCookie(response, result.access_token);
    return { success: true };
  }

  @Post('auth/logout')
  @AuditAdminAction('ADMIN_SIGN_OUT', 'admin')
  @UseGuards(AdminAuthGuard)
  async logout(
    @Req() request: AdminRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    await this.adminService.revokeSession(
      request.user.jti,
      adminAuditContext(request),
    );
    clearAdminCookies(response);
    return { success: true };
  }

  @Get('auth/session')
  @UseGuards(AdminAuthGuard)
  session() {
    return { authenticated: true };
  }

  @Get('shops/pending')
  @UseGuards(AdminAuthGuard)
  async getPendingShops() {
    return this.adminService.getPendingShops();
  }

  @Post('shops/:id/verify')
  @AuditAdminAction('ADMIN_SHOP_REVIEW', 'shop')
  @UseGuards(AdminAuthGuard)
  async verifyShop(
    @Param('id', ParseUUIDPipe) shopId: string,
    @Body() body: VerifyShopDto,
    @Req() request: AdminRequest,
  ) {
    return this.adminService.verifyShop(
      shopId,
      body,
      adminAuditContext(request),
    );
  }

  @Post('add')
  @AuditAdminAction('ADMIN_CREATE', 'admin')
  @UseGuards(AdminAuthGuard)
  async addAdmin(@Body() body: AddAdminDto, @Req() request: AdminRequest) {
    return this.adminService.addAdmin(
      body.email,
      body.password,
      adminAuditContext(request),
    );
  }

  @Get('disputes')
  @UseGuards(AdminAuthGuard)
  async getDisputes() {
    return this.adminService.getDisputes();
  }

  @Post('orders/:id/force-approve')
  @AuditAdminAction('ADMIN_DISPUTE_APPROVE', 'order')
  @UseGuards(AdminAuthGuard)
  async forceApproveOrder(
    @Param('id', ParseUUIDPipe) orderId: string,
    @Body() body: DisputeDecisionDto,
    @Req() req: AdminRequest,
  ) {
    return this.adminService.forceApproveOrder(
      orderId,
      req.user.sub,
      body.receiptId,
      body.confirmed,
      adminAuditContext(req),
    );
  }

  @Post('orders/:id/uphold-rejection')
  @AuditAdminAction('ADMIN_DISPUTE_UPHOLD', 'order')
  @UseGuards(AdminAuthGuard)
  async upholdRejection(
    @Param('id', ParseUUIDPipe) orderId: string,
    @Body() body: DisputeDecisionDto,
    @Req() req: AdminRequest,
  ) {
    return this.adminService.upholdRejection(
      orderId,
      req.user.sub,
      body.receiptId,
      body.reason,
      adminAuditContext(req),
    );
  }

  @Get('daemon-devices')
  @UseGuards(AdminAuthGuard)
  async getDaemonDevices() {
    return this.adminService.getDaemonDevices();
  }

  @Post('daemon-devices/:id/revoke')
  @AuditAdminAction('ADMIN_DEVICE_REVOKE', 'daemon_device')
  @UseGuards(AdminAuthGuard)
  async revokeDaemonDevice(
    @Param('id', ParseUUIDPipe) deviceId: string,
    @Req() request: AdminRequest,
  ) {
    return this.adminService.revokeDaemonDevice(
      deviceId,
      adminAuditContext(request),
    );
  }

  @Post('daemon-devices/:id/rescan')
  @AuditAdminAction('ADMIN_DEVICE_RESCAN_DISPATCH', 'daemon_device')
  @UseGuards(AdminAuthGuard)
  async rescanDaemonDevice(
    @Param('id', ParseUUIDPipe) deviceId: string,
    @Req() request: AdminRequest,
  ) {
    return this.adminService.rescanDaemonDevice(
      deviceId,
      adminAuditContext(request),
    );
  }
}
