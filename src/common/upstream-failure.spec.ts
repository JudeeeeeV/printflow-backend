import {
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
  type ExecutionContext,
} from '@nestjs/common';
import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';
import { AuthService } from '../auth/auth.service';
import { SupabaseAuthGuard } from '../iam/guards/supabase-auth.guard';
import { OrdersService } from '../orders/orders.service';
import { PrintableDocumentService } from '../orders/printable-document.service';
import { SupabaseService } from '../supabase/supabase.service';
import { isTemporaryAuthFailure, throwIfReadFailed } from './upstream-failure';

const outage = { code: '', message: 'TypeError: fetch failed' };
const noRow = { code: 'PGRST116', message: 'no rows' };

function profileClient(result: { data: unknown; error: unknown }) {
  return {
    from: jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      single: jest.fn().mockResolvedValue(result),
    }),
  };
}

describe('throwIfReadFailed', () => {
  it.each([noRow, { code: '22P02', message: 'bad uuid' }, null, undefined])(
    'leaves a missing row to the caller: %j',
    (error) => expect(() => throwIfReadFailed(error)).not.toThrow(),
  );

  it('reports a failed read as unavailable', () => {
    expect(() => throwIfReadFailed(outage)).toThrow(
      ServiceUnavailableException,
    );
  });
});

describe('isTemporaryAuthFailure', () => {
  it.each([
    [new AuthRetryableFetchError('Failed to fetch', 0), true],
    [
      new AuthApiError('Too many requests', 429, 'over_request_rate_limit'),
      true,
    ],
    [new AuthApiError('Database error', 500, undefined), true],
    [new AuthApiError('Invalid token', 400, 'refresh_token_not_found'), false],
    [new AuthApiError('Bad JWT', 403, 'bad_jwt'), false],
    [null, false],
  ])('classifies %s', (error, expected) => {
    expect(isTemporaryAuthFailure(error)).toBe(expected);
  });
});

describe('AuthService.refresh', () => {
  function service(
    refreshSession: jest.Mock,
    profile = profileClient({ data: { role: 'STUDENT' }, error: null }),
  ) {
    return new AuthService({
      createSessionClient: () => ({ auth: { refreshSession } }),
      getAdminClient: () => profile,
    } as unknown as SupabaseService);
  }
  const session = {
    data: {
      user: { id: 'student', email: 'student@example.com' },
      session: { access_token: 'a', refresh_token: 'r', expires_in: 3600 },
    },
    error: null,
  };
  const failure = (error: unknown) => ({
    data: { user: null, session: null },
    error,
  });

  it('keeps the session when Supabase cannot answer', async () => {
    await expect(
      service(
        jest
          .fn()
          .mockResolvedValue(
            failure(new AuthRetryableFetchError('Failed to fetch', 0)),
          ),
      ).refresh('token'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('keeps the session when the refresh call throws', async () => {
    await expect(
      service(jest.fn().mockRejectedValue(new Error('socket hang up'))).refresh(
        'token',
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('rejects a token Supabase refused', async () => {
    await expect(
      service(
        jest
          .fn()
          .mockResolvedValue(
            failure(
              new AuthApiError('Invalid', 400, 'refresh_token_not_found'),
            ),
          ),
      ).refresh('token'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('does not treat a failed profile read as a missing account', async () => {
    await expect(
      service(
        jest.fn().mockResolvedValue(session),
        profileClient({ data: null, error: outage }),
      ).refresh('token'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('rejects a confirmed missing profile', async () => {
    await expect(
      service(
        jest.fn().mockResolvedValue(session),
        profileClient({ data: null, error: noRow }),
      ).refresh('token'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('SupabaseAuthGuard', () => {
  function activate(
    authResult: { data: { user: unknown }; error: unknown },
    profile = profileClient({ data: { role: 'STUDENT' }, error: null }),
  ) {
    const client = {
      ...profile,
      auth: { getUser: jest.fn().mockResolvedValue(authResult) },
    };
    const guard = new SupabaseAuthGuard({
      getAdminClient: () => client,
    } as unknown as SupabaseService);
    return guard.canActivate({
      switchToHttp: () => ({
        getRequest: () => ({
          headers: { authorization: 'Bearer token' },
          query: {},
        }),
      }),
    } as unknown as ExecutionContext);
  }

  it('reports an Auth outage instead of an invalid token', async () => {
    await expect(
      activate({
        data: { user: null },
        error: new AuthRetryableFetchError('Failed to fetch', 0),
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('still rejects an invalid token', async () => {
    await expect(
      activate({
        data: { user: null },
        error: new AuthApiError('Bad JWT', 403, 'bad_jwt'),
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('reports a failed profile read as an outage', async () => {
    await expect(
      activate(
        { data: { user: { id: 'student' } }, error: null },
        profileClient({ data: null, error: outage }),
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('SupabaseAuthGuard role lookup', () => {
  const alice = '00000000-0000-4000-8000-00000000000a';
  const bob = '00000000-0000-4000-8000-00000000000b';
  const roles: Record<string, string> = { [alice]: 'STUDENT', [bob]: 'CLERK' };
  const tokenFor = (claims: unknown) =>
    `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

  function setup(token: string, user: { id: string } | null) {
    const read: string[] = [];
    let confirmAuth: () => void = () => undefined;
    const confirmed = new Promise<void>((resolve) => (confirmAuth = resolve));
    const client = {
      auth: {
        getUser: jest.fn(async () => {
          await confirmed;
          return {
            data: { user },
            error: user ? null : new AuthApiError('Bad JWT', 403, 'bad_jwt'),
          };
        }),
      },
      from: () => ({
        select: () => ({
          eq: (_column: string, id: string) => ({
            single: () => {
              read.push(id);
              return Promise.resolve({
                data: roles[id] ? { role: roles[id] } : null,
                error: roles[id] ? null : noRow,
              });
            },
          }),
        }),
      }),
    };
    const request: {
      headers: { authorization: string };
      query: object;
      user?: { id: string; role: string };
    } = { headers: { authorization: `Bearer ${token}` }, query: {} };
    const result = new SupabaseAuthGuard({
      getAdminClient: () => client,
    } as unknown as SupabaseService).canActivate({
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext);
    return { read, request, result, confirmAuth };
  }

  it('reads the role while Auth is still checking the token', async () => {
    const f = setup(tokenFor({ sub: alice }), { id: alice });
    expect(f.read).toEqual([alice]);
    expect(f.request.user).toBeUndefined();
    f.confirmAuth();
    await expect(f.result).resolves.toBe(true);
    expect(f.read).toEqual([alice]);
    expect(f.request.user).toMatchObject({ id: alice, role: 'STUDENT' });
  });

  it('never uses the role of an account Auth did not confirm', async () => {
    const f = setup(tokenFor({ sub: bob }), { id: alice });
    f.confirmAuth();
    await expect(f.result).resolves.toBe(true);
    expect(f.request.user).toMatchObject({ id: alice, role: 'STUDENT' });
  });

  it('rejects a forged token even when the claimed account exists', async () => {
    const f = setup(tokenFor({ sub: bob }), null);
    f.confirmAuth();
    await expect(f.result).rejects.toBeInstanceOf(UnauthorizedException);
    expect(f.request.user).toBeUndefined();
  });

  it.each([
    'opaque',
    'a.%%%.c',
    tokenFor(null),
    tokenFor({ sub: 5 }),
    tokenFor({ sub: 'x,y' }),
  ])('waits for Auth when the token names no account: %s', async (token) => {
    const f = setup(token, { id: alice });
    expect(f.read).toEqual([]);
    f.confirmAuth();
    await expect(f.result).resolves.toBe(true);
    expect(f.read).toEqual([alice]);
  });
});

describe('OrdersService.getUserOrders', () => {
  function list(rows: unknown[]) {
    const query: Record<string, unknown> = {
      then: (resolve: (value: unknown) => void) =>
        resolve({ data: rows, error: null, count: rows.length }),
    };
    for (const name of ['select', 'eq', 'neq', 'order', 'range'])
      query[name] = jest.fn().mockReturnValue(query);
    const from = jest.fn().mockReturnValue(query);
    const service = new OrdersService(
      { getAdminClient: () => ({ from }) } as unknown as SupabaseService,
      {} as PrintableDocumentService,
    );
    return { from, result: service.getUserOrders('student') };
  }
  const attempt = (
    attempt_number: number,
    status: string,
    resolved_at: string | null = null,
  ) => ({ attempt_number, status, resolved_at });

  it('takes the stage from the newest attempt in one read and hides attempts', async () => {
    const { from, result } = list([
      {
        id: 'printing',
        state: 'IN_PRODUCTION',
        print_jobs: [
          attempt(1, 'SUBMITTED', '2026-12-01T00:00:00Z'),
          attempt(3, 'DOWNLOADING'),
          attempt(2, 'SUBMITTED', '2026-12-02T00:00:00Z'),
        ],
      },
      { id: 'waiting', state: 'IN_PRODUCTION', print_jobs: [] },
      { id: 'new', state: 'OPEN_INQUIRY', print_jobs: [] },
    ]);
    const { data } = await result;
    expect(data.map((order) => order.fulfillment_stage)).toEqual([
      'PRINTING',
      'PREPARING',
      null,
    ]);
    expect(JSON.stringify(data)).not.toContain('print_jobs');
    expect(from).toHaveBeenCalledTimes(1);
  });
});

describe('OrdersService.getOrder', () => {
  function service(error: unknown) {
    return new OrdersService(
      {
        getAdminClient: () => profileClient({ data: null, error }),
      } as unknown as SupabaseService,
      {} as PrintableDocumentService,
    );
  }

  it('returns not found only for a confirmed missing order', async () => {
    await expect(service(noRow).getOrder('s', 'o')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('reports a database failure as unavailable', async () => {
    await expect(service(outage).getOrder('s', 'o')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
