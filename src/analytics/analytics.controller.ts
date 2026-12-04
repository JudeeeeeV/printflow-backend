import {
  Controller,
  Get,
  Header,
  UseGuards,
  Query,
  Req,
  StreamableFile,
  UnauthorizedException,
} from '@nestjs/common';
import { AnalyticsService } from './analytics.service';
import { SupabaseAuthGuard } from '../iam/guards/supabase-auth.guard';
import { RolesGuard } from '../iam/guards/roles.guard';
import type { AuthenticatedRequest } from '../iam/authenticated-request';
import { Roles } from '../iam/decorators/roles.decorator';
import type { AnalyticsDateQuery } from './analytics-range';

@Controller('analytics')
@UseGuards(SupabaseAuthGuard, RolesGuard)
export class AnalyticsController {
  constructor(private readonly analyticsService: AnalyticsService) {}

  @Get()
  @Roles('CLERK')
  async getAnalytics(
    @Req() req: Partial<AuthenticatedRequest>,
    @Query() query: AnalyticsDateQuery,
  ) {
    return this.analyticsService.getShopAnalytics(this.getShopId(req), query);
  }

  @Get('export')
  @Roles('CLERK')
  @Header('Cache-Control', 'private, no-store')
  async exportAnalytics(
    @Req() req: Partial<AuthenticatedRequest>,
    @Query() query: AnalyticsDateQuery,
  ) {
    const csv = await this.analyticsService.exportShopAnalytics(
      this.getShopId(req),
      query,
    );
    return new StreamableFile(Buffer.from(csv, 'utf8'), {
      type: 'text/csv; charset=utf-8',
      disposition: 'attachment; filename="shop_orders.csv"',
    });
  }

  private getShopId(req: Partial<AuthenticatedRequest>): string {
    if (!req.user?.id)
      throw new UnauthorizedException('Shop authentication is required.');
    return req.user.id;
  }
}
