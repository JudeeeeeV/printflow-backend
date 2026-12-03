import {
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

// Use only after Supabase has authenticated the token or returned it in a session.
function sessionId(token: string): string {
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString(),
    );
    if (
      typeof claims === 'object' &&
      claims !== null &&
      'session_id' in claims &&
      typeof claims.session_id === 'string' &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(claims.session_id)
    )
      return claims.session_id;
  } catch {
    /* Invalid session format */
  }
  throw new UnauthorizedException('Invalid session.');
}

export async function sessionApproval(
  client: SupabaseClient,
  token: string,
  userId: string,
  action: 'approve' | 'check' | 'revoke',
) {
  const response = await client.rpc('pf_session_access', {
    sid: sessionId(token),
    uid: userId,
    operation: action,
  });
  const data: unknown = response.data;
  if (response.error)
    throw new ServiceUnavailableException('Session service unavailable.');
  if (data !== true)
    throw new UnauthorizedException('Sign in to PrintFlow again.');
}
