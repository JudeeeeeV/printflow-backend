import { Controller, Get, UseGuards, Req } from '@nestjs/common';
import { SupabaseAuthGuard } from './guards/supabase-auth.guard';
import { RolesGuard } from './guards/roles.guard';
import { Roles } from './decorators/roles.decorator';
import type { AuthenticatedRequest } from './authenticated-request';

@Controller('iam')
@UseGuards(SupabaseAuthGuard, RolesGuard)
export class IamController {
  @Get('clerk-dashboard')
  @Roles('CLERK', 'MANAGER')
  getClerkData(@Req() req: AuthenticatedRequest) {
    return {
      message: 'Welcome to the Clerk Dashboard',
      user: req.user,
    };
  }
}
