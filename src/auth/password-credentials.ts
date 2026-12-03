import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHmac, randomUUID } from 'node:crypto';
import { SupabaseClient } from '@supabase/supabase-js';
import { PASSWORD_RULE, unmetPasswordRules } from './password-policy';

export function validateNewPassword(password: string) {
  if (typeof password !== 'string' || unmetPasswordRules(password).length)
    throw new BadRequestException(PASSWORD_RULE);
}

export function newCredential() {
  const version = process.env.PASSWORD_KEY_VERSION;
  if (!version || !/^[1-9][0-9]{0,5}$/.test(version))
    throw new ServiceUnavailableException('Password service unavailable.');
  return version + '.' + randomUUID();
}

export function derivePassword(password: string, descriptor: string): string {
  const match = /^([1-9][0-9]{0,5})\.([a-f0-9-]{36})$/.exec(descriptor);
  const key = match && process.env['PASSWORD_HMAC_KEY_' + match[1]];
  if (!key || !/^[a-fA-F0-9]{64}$/.test(key))
    throw new ServiceUnavailableException('Password service unavailable.');
  return (
    'Pf1!' +
    createHmac('sha256', Buffer.from(key, 'hex'))
      .update(descriptor)
      .update('\0')
      .update(password, 'utf8')
      .digest('base64url')
  );
}

export async function credentialForLogin(
  client: SupabaseClient,
  email: string,
  password: string,
) {
  const response = await client.rpc('pf_password_descriptor', {
    login_email: email,
  });
  const data: unknown = response.data;
  if (response.error)
    throw new ServiceUnavailableException('Password service unavailable.');
  // Unknown identities still go through a normal provider sign-in with an unusable credential.
  if (data === 'legacy') return password;
  return derivePassword(
    password,
    typeof data === 'string' ? data : newCredential(),
  );
}
