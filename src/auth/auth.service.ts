import {
  Injectable,
  BadRequestException,
  InternalServerErrorException,
  UnauthorizedException,
  ServiceUnavailableException,
  Logger,
  HttpException,
} from '@nestjs/common';
import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import { SupabaseService } from '../supabase/supabase.service';
import {
  isTemporaryAuthFailure,
  throwIfReadFailed,
} from '../common/upstream-failure';
import { LoginDto } from './dto/login.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';

import { randomUUID } from 'node:crypto';
import {
  credentialForLogin,
  derivePassword,
  newCredential,
  validateNewPassword,
} from './password-credentials';
import { sessionApproval } from './session-approval';
import { RegistrationDto, ResetPasswordDto } from './dto/password-flows.dto';

interface ProfileNames {
  first_name: string | null;
  last_name: string | null;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(private readonly supabaseService: SupabaseService) {}

  async getProfile(userId: string) {
    const { data, error } = await this.supabaseService
      .getAdminClient()
      .from('users')
      .select('first_name, last_name')
      .eq('id', userId)
      .single<ProfileNames>();
    if (error || !data)
      throw new InternalServerErrorException('Unable to load your profile.');
    return { firstName: data.first_name || '', lastName: data.last_name || '' };
  }

  async updateProfile(userId: string, dto: UpdateProfileDto) {
    const { data, error } = await this.supabaseService
      .getAdminClient()
      .from('users')
      .update({ first_name: dto.firstName, last_name: dto.lastName })
      .eq('id', userId)
      .select('first_name, last_name')
      .single<ProfileNames>();
    if (error || !data)
      throw new InternalServerErrorException(
        'Unable to save your name. Please try again.',
      );
    return { firstName: data.first_name, lastName: data.last_name };
  }

  async register(dto: RegistrationDto) {
    validateNewPassword(dto.password);
    if (dto.role === 'Print Shop' && !dto.shopName?.trim())
      throw new BadRequestException('Enter a shop name.');
    const descriptor = newCredential();
    const password = derivePassword(dto.password, descriptor);
    const ticket = randomUUID();
    const email = dto.email.trim().toLowerCase();
    const { error: preparationError } = await this.supabaseService
      .getAdminClient()
      .rpc('pf_prepare_signup', {
        login_email: email,
        ticket,
        descriptor,
      });
    if (preparationError)
      throw new ServiceUnavailableException('Registration unavailable.');
    const { error } = await this.supabaseService
      .createSessionClient(true)
      .auth.signUp({
        email,
        password,
        options: {
          captchaToken: dto.captchaToken,
          data: {
            pf_ticket: ticket,
            role: dto.role === 'Print Shop' ? 'CLERK' : 'STUDENT',
            first_name: dto.firstName.trim(),
            last_name: dto.lastName.trim(),
            shop_name: dto.shopName?.trim(),
          },
        },
      });
    if (error?.code === 'captcha_failed')
      throw new BadRequestException(
        'The security check failed. Please complete it again.',
      );
    if (error)
      throw new HttpException(
        error.status === 429
          ? 'Please wait before requesting another email.'
          : 'Could not send the confirmation email.',
        error.status === 429 ? 429 : 400,
      );
    return { requiresEmailVerification: true, email };
  }

  private async replacePassword(
    id: string,
    credential: { password: string; app_metadata: { pf_credential: string } },
  ) {
    const { error } = await this.supabaseService
      .getAdminClient()
      .auth.admin.updateUserById(id, credential);
    if (error)
      throw new ServiceUnavailableException(
        'Could not save your new password.',
      );
  }

  private replacementCredential(password: string) {
    const descriptor = newCredential();
    return {
      password: derivePassword(password, descriptor),
      app_metadata: { pf_credential: descriptor },
    };
  }

  async resetPassword(dto: ResetPasswordDto) {
    validateNewPassword(dto.password);
    // Check key availability before consuming the recovery code.
    const credential = this.replacementCredential(dto.password);
    const client = this.supabaseService.createSessionClient();
    const { data, error } = await client.auth.verifyOtp({
      email: dto.email,
      token: dto.code,
      type: 'recovery',
    });
    if (error || !data.user || !data.session)
      throw new BadRequestException('The recovery code is invalid or expired.');
    try {
      await this.replacePassword(data.user.id, credential);
    } finally {
      await client.auth.signOut({ scope: 'local' });
    }
    return { success: true };
  }

  async login(loginDto: LoginDto) {
    const { email, password } = loginDto;
    const supabase = this.supabaseService.createSessionClient();

    let authResult;
    try {
      authResult = await supabase.auth.signInWithPassword({
        email,
        password: await credentialForLogin(
          this.supabaseService.getAdminClient(),
          email,
          password,
        ),
      });
    } catch (error) {
      if (isAuthRetryableFetchError(error)) {
        throw new ServiceUnavailableException(
          'Sign-in service unavailable. Please try again.',
        );
      }
      throw error;
    }

    const { data: authData, error: authError } = authResult;

    if (isAuthRetryableFetchError(authError)) {
      throw new ServiceUnavailableException(
        'Sign-in service unavailable. Please try again.',
      );
    }
    if (authError) throw new UnauthorizedException('Invalid credentials');

    if (!authData.user.email_confirmed_at) {
      throw new UnauthorizedException('Verify your email before signing in.');
    }

    // Signing in changes the auth client's session. Keep this trusted profile
    // lookup on a separate service-role client, as in SupabaseAuthGuard.
    const { data: users, error: userError } = await this.supabaseService
      .getAdminClient()
      .from('users')
      .select('role')
      .eq('id', authData.user.id);

    if (userError) {
      throw new InternalServerErrorException('Database access error.');
    }

    const userData = users && users.length > 0 ? users[0] : null;

    if (!userData) {
      throw new InternalServerErrorException(
        'Account profile found, but record is unreadable.',
      );
    }

    const frontendRoleTag =
      userData.role === 'CLERK' || userData.role === 'MANAGER'
        ? 'Print Shop'
        : 'Student';

    if (!authData.session?.access_token || !authData.session.refresh_token) {
      throw new UnauthorizedException('Unable to establish a session');
    }

    await sessionApproval(
      this.supabaseService.getAdminClient(),
      authData.session.access_token,
      authData.user.id,
      'approve',
    );
    return {
      accessToken: authData.session.access_token,
      refreshToken: authData.session.refresh_token,
      expiresIn: authData.session.expires_in || 3600,
      user: {
        id: authData.user.id,
        email: authData.user.email,
        roleTag: frontendRoleTag,
      },
    };
  }

  private sessionServiceUnavailable() {
    return new ServiceUnavailableException(
      'Session service unavailable. Please try again.',
    );
  }

  async refresh(refreshToken: string) {
    const { data, error } = await this.supabaseService
      .createSessionClient()
      .auth.refreshSession({ refresh_token: refreshToken })
      .catch(() => {
        throw this.sessionServiceUnavailable();
      });
    if (isTemporaryAuthFailure(error)) throw this.sessionServiceUnavailable();
    if (
      error ||
      !data.session?.access_token ||
      !data.session.refresh_token ||
      !data.user
    ) {
      throw new UnauthorizedException('Session refresh failed');
    }
    await sessionApproval(
      this.supabaseService.getAdminClient(),
      data.session.access_token,
      data.user.id,
      'check',
    );
    const { data: profile, error: profileError } = await this.supabaseService
      .getAdminClient()
      .from('users')
      .select('role')
      .eq('id', data.user.id)
      .single();
    throwIfReadFailed(profileError);
    if (profileError || !profile) {
      throw new UnauthorizedException('User profile not found');
    }
    return {
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
      expiresIn: data.session.expires_in || 3600,
      user: {
        id: data.user.id,
        email: data.user.email,
        roleTag:
          profile.role === 'CLERK' || profile.role === 'MANAGER'
            ? 'Print Shop'
            : 'Student',
      },
    };
  }

  async logout(accessToken?: string): Promise<void> {
    if (!accessToken) return;
    const admin = this.supabaseService.getAdminClient();
    const { data } = await admin.auth.getUser(accessToken);
    if (data.user)
      await sessionApproval(admin, accessToken, data.user.id, 'revoke');
    await this.supabaseService
      .getAdminClient()
      .auth.admin.signOut(accessToken, 'local')
      .catch(() => undefined);
  }
  async changePassword(userId: string, dto: ChangePasswordDto) {
    const supabase = this.supabaseService.getAdminClient();

    validateNewPassword(dto.newPassword);
    // 1. Fetch user's email to verify current password via signIn
    const { data: user, error: userError } =
      await supabase.auth.admin.getUserById(userId);
    if (userError || !user.user?.email) {
      throw new InternalServerErrorException('User not found.');
    }

    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException(
        'Your new password cannot be the same as your old password.',
      );
    }

    // 2. Verify current password
    const verifier = this.supabaseService.createSessionClient();
    const { error: signInError } = await verifier.auth.signInWithPassword({
      email: user.user.email,
      password: await credentialForLogin(
        supabase,
        user.user.email,
        dto.currentPassword,
      ),
    });

    if (signInError) {
      throw new BadRequestException('Incorrect current password.');
    }

    try {
      await this.replacePassword(
        userId,
        this.replacementCredential(dto.newPassword),
      );
    } finally {
      await verifier.auth.signOut({ scope: 'local' });
    }

    return { success: true, message: 'Password updated successfully.' };
  }
}
