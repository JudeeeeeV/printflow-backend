import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import {
  isTemporaryAuthFailure,
  throwIfReadFailed,
} from '../../common/upstream-failure';
import { Request } from 'express';
import {
  bearerToken,
  readCookie,
  USER_ACCESS_COOKIE,
} from '../../auth/auth-cookies';

const ACCOUNT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The account a token names. Not proof of anything until Auth confirms it. */
function claimedAccountId(token: string): string | null {
  try {
    const claims = JSON.parse(
      Buffer.from(token.split('.')[1] || '', 'base64url').toString('utf8'),
    ) as { sub?: unknown } | null;
    const id = claims?.sub;
    return typeof id === 'string' && ACCOUNT_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

@Injectable()
export class SupabaseAuthGuard implements CanActivate {
  constructor(private readonly supabaseService: SupabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const queryToken =
      typeof request.query?.token === 'string' && request.query.token
        ? request.query.token
        : undefined;
    const token =
      bearerToken(request) ||
      readCookie(request, USER_ACCESS_COOKIE) ||
      queryToken;

    if (!token) {
      throw new UnauthorizedException(
        'Missing or invalid Authorization header',
      );
    }

    const supabase = this.supabaseService.getAdminClient();

    const readProfile = async (id: string) =>
      await supabase
        .from('users')
        .select('role')
        .eq('id', id)
        .single<{ role: string }>();

    // Supabase Auth decides whether the token is valid. The role is read at the
    // same time, using the account the token claims to be for, and is used only
    // when Auth confirms that same account.
    const claimedId = claimedAccountId(token);
    const [
      {
        data: { user },
        error,
      },
      claimedProfile,
    ] = await Promise.all([
      supabase.auth.getUser(token),
      claimedId ? readProfile(claimedId) : null,
    ]);

    if (isTemporaryAuthFailure(error)) {
      throw new ServiceUnavailableException(
        'Sign-in service unavailable. Please try again.',
      );
    }
    if (error || !user) {
      throw new UnauthorizedException('Invalid or expired token');
    }

    const { data: userProfile, error: profileError } =
      claimedProfile && claimedId === user.id
        ? claimedProfile
        : await readProfile(user.id);

    throwIfReadFailed(profileError);
    if (profileError || !userProfile) {
      throw new UnauthorizedException('User profile not found');
    }

    // Attach user payload and role to request
    request['user'] = {
      id: user.id,
      email: user.email,
      role: userProfile.role,
    };

    return true;
  }
}
