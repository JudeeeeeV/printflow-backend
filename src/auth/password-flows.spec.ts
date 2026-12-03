import { randomBytes } from 'node:crypto';
import { AuthService } from './auth.service';
import { SupabaseAuthGuard } from '../iam/guards/supabase-auth.guard';
import type { SupabaseService } from '../supabase/supabase.service';
import type { ExecutionContext } from '@nestjs/common';
import {
  credentialForLogin,
  derivePassword,
  validateNewPassword,
} from './password-credentials';
import { sessionApproval } from './session-approval';

const sid = 'c573adf1-09d8-4322-bd74-c98e24934cb5';
const token =
  'header.' +
  Buffer.from(JSON.stringify({ session_id: sid })).toString('base64url') +
  '.sig';
const strong = (n: number) => 'Aa1!' + 'x'.repeat(n - 4);

describe('PrintFlow password policy', () => {
  const original = {
    version: process.env.PASSWORD_KEY_VERSION,
    key: process.env.PASSWORD_HMAC_KEY_1,
  };
  beforeAll(() => {
    process.env.PASSWORD_KEY_VERSION = '1';
    process.env.PASSWORD_HMAC_KEY_1 = randomBytes(32).toString('hex');
  });
  afterAll(() => {
    for (const [key, value] of Object.entries({
      PASSWORD_KEY_VERSION: original.version,
      PASSWORD_HMAC_KEY_1: original.key,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  it.each([8, 72, 73, 127, 128])('accepts %i characters', (n) =>
    expect(() => validateNewPassword(strong(n))).not.toThrow(),
  );
  it.each([
    strong(7),
    strong(129),
    'abcde1!x',
    'ABCDE1!X',
    'Abcdefg!',
    'Abcdef1 ',
    'Abcdef1\u00e9',
  ])('rejects an invalid password', (value) =>
    expect(() => validateNewPassword(value)).toThrow(),
  );
  it('counts Unicode code points and includes every character in the provider credential', async () => {
    const s = strong(127) + '\u{1f600}',
      descriptor = '1.' + sid;
    validateNewPassword(s);
    const encoded = derivePassword(s, descriptor);
    expect(encoded.length).toBeLessThan(72);
    expect(derivePassword(strong(127) + ' ', descriptor)).not.toBe(encoded);
    const provider = { rpc: async () => ({ data: descriptor }) } as never;
    expect(await credentialForLogin(provider, 'student@example.test', s)).toBe(
      encoded,
    );
  });
  it('keeps a recovery code usable after invalid input and never updates on an expired code', async () => {
    const verifyOtp = jest
      .fn()
      .mockResolvedValue({ data: {}, error: { code: 'otp_expired' } });
    const service = new AuthService({
      createSessionClient: () => ({ auth: { verifyOtp } }),
    } as unknown as SupabaseService);
    const request = {
      email: 'student@example.test',
      code: '12345678',
      password: strong(129),
    };
    await expect(service.resetPassword(request)).rejects.toThrow('8');
    expect(verifyOtp).not.toHaveBeenCalled();
    await expect(
      service.resetPassword({ ...request, password: strong(128) }),
    ).rejects.toThrow('expired');
  });
  it.each(['Student', 'Print Shop'] as const)(
    'registers %s with a derived password and preserves CAPTCHA and profile metadata',
    async (role) => {
      const rpc = jest.fn().mockResolvedValue({ error: null });
      const signUp = jest.fn().mockResolvedValue({ error: null });
      const service = new AuthService({
        getAdminClient: () => ({ rpc }),
        createSessionClient: () => ({ auth: { signUp } }),
      } as unknown as SupabaseService);
      const password = strong(128);
      await service.register({
        role,
        email: 'test@example.test',
        firstName: 'A',
        lastName: 'B',
        shopName: 'Shop',
        captchaToken: 'test-token',
        password,
      });
      const [{ descriptor, ticket }] = rpc.mock.calls.map((call) => call[1]);
      expect(signUp).toHaveBeenCalledWith(
        expect.objectContaining({
          password: derivePassword(password, descriptor),
          options: expect.objectContaining({
            captchaToken: 'test-token',
            data: expect.objectContaining({
              pf_ticket: ticket,
              role: role === 'Student' ? 'STUDENT' : 'CLERK',
            }),
          }),
        }),
      );
    },
  );
  it('changes a legacy password, recovers it, and verifies all 128 characters on sign-in', async () => {
    const email = 'student@example.test';
    const user = {
      id: sid,
      email,
      email_confirmed_at: new Date().toISOString(),
    };
    const first = strong(128);
    const second = first.slice(0, -1) + 'y';
    let stored = strong(8);
    let descriptor = 'legacy';
    const signOut = jest.fn().mockResolvedValue({ error: null });
    const session = { access_token: token, refresh_token: 'test-refresh' };
    const auth = {
      signInWithPassword: async (input: { password: string }) =>
        input.password === stored
          ? { data: { user, session }, error: null }
          : { data: {}, error: { message: 'Invalid credentials' } },
      verifyOtp: jest
        .fn()
        .mockResolvedValue({ data: { user, session }, error: null }),
      signOut,
    };
    const admin = {
      getUserById: async () => ({ data: { user } }),
      updateUserById: jest.fn(
        async (
          id: string,
          input: { password: string; app_metadata: { pf_credential: string } },
        ) => {
          expect(id).toBe(user.id);
          expect(Buffer.byteLength(input.password)).toBeLessThanOrEqual(72);
          stored = input.password;
          descriptor = input.app_metadata.pf_credential;
          return { error: null };
        },
      ),
    };
    const client = {
      auth: { admin },
      rpc: async (name: string) => ({
        data: name === 'pf_password_descriptor' ? descriptor : true,
      }),
      from: () => ({
        select: () => ({ eq: async () => ({ data: [{ role: 'STUDENT' }] }) }),
      }),
    };
    const service = new AuthService({
      getAdminClient: () => client,
      createSessionClient: () => ({ auth }),
    } as unknown as SupabaseService);
    const legacy = stored;
    await expect(
      service.changePassword(user.id, {
        currentPassword: second,
        newPassword: first,
      }),
    ).rejects.toThrow('Incorrect current password');
    expect(admin.updateUserById).not.toHaveBeenCalled();
    await service.changePassword(user.id, {
      currentPassword: legacy,
      newPassword: first,
    });
    await expect(
      service.login({ email, password: first }),
    ).resolves.toHaveProperty('user.id', user.id);
    await expect(service.login({ email, password: legacy })).rejects.toThrow(
      'Invalid credentials',
    );
    await expect(service.login({ email, password: second })).rejects.toThrow(
      'Invalid credentials',
    );
    const code = '12345678';
    await service.resetPassword({ email, code, password: second });
    expect(auth.verifyOtp).toHaveBeenCalledWith({
      email,
      token: code,
      type: 'recovery',
    });
    await expect(
      service.login({ email, password: second }),
    ).resolves.toHaveProperty('user.id', user.id);
    await expect(service.login({ email, password: first })).rejects.toThrow(
      'Invalid credentials',
    );
    expect(signOut).toHaveBeenCalledTimes(2);
  });
  it('checks approval after token authentication and before reading the profile', async () => {
    const client = {
      auth: { getUser: async () => ({ data: { user: { id: 'test' } } }) },
      rpc: jest.fn().mockResolvedValue({ data: false }),
      from: jest.fn(),
    };
    const guard = new SupabaseAuthGuard({
      getAdminClient: () => client,
    } as unknown as SupabaseService);
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({ headers: { authorization: 'Bearer ' + token } }),
      }),
    } as unknown as ExecutionContext;
    await expect(guard.canActivate(context)).rejects.toThrow('Sign in');
    expect(client.from).not.toHaveBeenCalled();
    expect(client.rpc).toHaveBeenCalledWith('pf_session_access', {
      sid,
      uid: 'test',
      operation: 'check',
    });
    await expect(
      sessionApproval(client as never, 'invalid', 'test', 'approve'),
    ).rejects.toThrow();
  });
});
