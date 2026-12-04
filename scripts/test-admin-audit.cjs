// Exercises the tracked migrations in disposable, in-memory PostgreSQL.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');

async function main() {
  const db = new PGlite();
  const admin = randomUUID();
  const shop = randomUUID();
  const device = randomUUID();
  const context = (requestId) => JSON.stringify({ actorId: admin, requestId });
  const scalar = async (sql, params = []) =>
    Object.values((await db.query(sql, params)).rows[0])[0];
  const asService = (sql, params) =>
    db.transaction(async (tx) => {
      await tx.exec('set local role service_role');
      return Object.values((await tx.query(sql, params)).rows[0])[0];
    });
  const auditRejected = (operation) =>
    assert.rejects(operation, (error) => error.code === 'PFA01');
  const migrate = (name) =>
    db.exec(readFileSync('supabase/migrations/' + name, 'utf8'));

  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create table public.admins (
        id uuid primary key default gen_random_uuid(), email text unique, password_hash text,
        is_2fa_enabled boolean not null default false,
        two_factor_secret text, two_factor_secret_encrypted text
      );
      create table public.orders(id uuid primary key);
      create table public.shops(id uuid primary key, name text, verification_status text, business_permit_url text);
      create table public.daemon_devices(id uuid primary key);
      grant select, insert, update on public.admins to service_role;
      grant select, delete on public.daemon_devices to service_role;
    `);
    await migrate('20260919_admin_sessions.sql');
    await migrate('20260919_admin_audit_events.sql');
    await migrate('20261005000000_security_remediation.sql');
    await migrate('20261204010000_shop_rejection_notifications.sql');
    await db.exec(
      'grant select, update on public.admin_sessions to service_role',
    );
    await db.query('insert into public.admins(id) values ($1)', [admin]);
    await db.query(
      "insert into public.shops values ($1, 'Test Shop', 'PENDING_REVIEW', 'current')",
      [shop],
    );
    await db.query('insert into public.daemon_devices values ($1)', [device]);
    await db.query(
      `
      insert into public.admin_audit_events(actor_id, action, outcome, request_id)
      values ($1, 'GET /admin', 'SUCCESS', 'historical')
    `,
      [admin],
    );

    await migrate('20261204020000_admin_action_auditing.sql');
    await db.exec(
      "alter table public.admin_audit_events add check (request_id <> 'blocked')",
    );

    for (const role of ['anon', 'authenticated', 'service_role']) {
      const allowed = role === 'service_role';
      for (const privilege of [
        'SELECT',
        'INSERT',
        'UPDATE',
        'DELETE',
        'TRUNCATE',
      ]) {
        assert.equal(
          await scalar(
            "select has_table_privilege($1, 'public.admin_audit_events', $2)",
            [role, privilege],
          ),
          allowed && ['SELECT', 'INSERT'].includes(privilege),
        );
      }
      const { rows } = await db.query(
        `
        select has_function_privilege($1, p.oid, 'EXECUTE') as allowed
        from pg_proc p join pg_namespace n on p.pronamespace = n.oid
        where n.nspname = 'public' and (p.proname like '%audited%' or p.proname = 'record_admin_audit')
      `,
        [role],
      );
      assert.equal(rows.length, 8);
      assert.ok(rows.every((row) => row.allowed === allowed));
    }
    assert.equal(
      await scalar(
        "select relrowsecurity from pg_class where oid = 'public.admin_audit_events'::regclass",
      ),
      true,
    );

    const challenge = 'a'.repeat(64);
    const session = 'b'.repeat(64);
    const login = (id) =>
      asService(
        `
      select public.begin_audited_admin_login($1, true, now() + interval '15 minutes', 'encrypted-seed-fixture', $2)
    `,
        [challenge, context(id)],
      );
    await auditRejected(() => login('blocked'));
    assert.equal(
      await scalar(
        'select two_factor_secret_encrypted from public.admins where id = $1',
        [admin],
      ),
      null,
    );
    assert.equal(
      await scalar('select count(*)::int from public.admin_login_challenges'),
      0,
    );
    await login('password');
    assert.equal(
      await asService('select public.reserve_admin_2fa_attempt($1, $2)', [
        admin,
        challenge,
      ]),
      true,
    );

    const enroll = (id) =>
      asService(
        `
      select public.complete_audited_admin_2fa(
        $1, floor(extract(epoch from now()) / 30)::bigint, true,
        'encrypted-seed-fixture', 'encrypted-seed-fixture', $2, now() + interval '15 minutes', $3
      )
    `,
        [challenge, session, context(id)],
      );
    await auditRejected(() => enroll('blocked'));
    assert.equal(
      await scalar('select is_2fa_enabled from public.admins where id = $1', [
        admin,
      ]),
      false,
    );
    assert.deepEqual(
      (
        await db.query(
          'select consumed_at, attempts from public.admin_login_challenges',
        )
      ).rows,
      [{ consumed_at: null, attempts: 1 }],
    );
    assert.equal(
      await scalar('select count(*)::int from public.admin_sessions'),
      0,
    );
    assert.equal(await enroll('enrollment'), true);
    assert.equal(await enroll('replay'), false);

    const logout = (id) =>
      asService('select public.revoke_audited_admin_session($1, $2)', [
        session,
        context(id),
      ]);
    await auditRejected(() => logout('blocked'));
    assert.equal(
      await scalar('select revoked_at from public.admin_sessions'),
      null,
    );
    assert.equal(await logout('logout'), true);
    assert.equal(await logout('repeated-logout'), false);

    const review = (id, permit = 'current') =>
      asService(
        `
      select public.review_audited_shop_application($1, $2, 'REJECTED', 'Test rejection reason', $3)
    `,
        [shop, permit, context(id)],
      );
    await auditRejected(() => review('blocked'));
    assert.equal(
      await scalar('select verification_status from public.shops'),
      'PENDING_REVIEW',
    );
    assert.equal(
      await scalar(
        'select count(*)::int from printflow_private.shop_rejection_emails',
      ),
      0,
    );
    assert.equal(await review('stale-review', 'previous'), false);
    assert.equal(await review('shop-review'), true);
    assert.equal(
      await scalar(
        'select count(*)::int from printflow_private.shop_rejection_emails',
      ),
      1,
    );

    const create = (id) =>
      asService(
        `
      select public.create_audited_admin('created@example.test', 'synthetic-hash', $1)
    `,
        [context(id)],
      );
    await auditRejected(() => create('blocked'));
    assert.equal(await scalar('select count(*)::int from public.admins'), 1);
    await create('create');
    const created = await scalar(
      "select id from public.admins where email = 'created@example.test'",
    );

    const revoke = (id) =>
      asService('select public.revoke_audited_admin_device($1, $2)', [
        device,
        context(id),
      ]);
    await auditRejected(() => revoke('blocked'));
    assert.equal(
      await scalar('select count(*)::int from public.daemon_devices'),
      1,
    );
    assert.equal(await revoke('device-revoke'), true);

    const { rows } = await db.query(`
      select request_id, action, target_id from public.admin_audit_events order by request_id
    `);
    assert.deepEqual(rows, [
      { request_id: 'create', action: 'ADMIN_CREATE', target_id: created },
      {
        request_id: 'device-revoke',
        action: 'ADMIN_DEVICE_REVOKE',
        target_id: device,
      },
      {
        request_id: 'enrollment',
        action: 'ADMIN_2FA_ENROLL',
        target_id: admin,
      },
      { request_id: 'historical', action: 'GET /admin', target_id: null },
      { request_id: 'logout', action: 'ADMIN_SIGN_OUT', target_id: admin },
      {
        request_id: 'password',
        action: 'ADMIN_PASSWORD_CHECK',
        target_id: admin,
      },
      {
        request_id: 'shop-review',
        action: 'ADMIN_SHOP_REJECT',
        target_id: shop,
      },
    ]);
    console.log(
      'Administrator audit permissions, history, and transactional rollback verified.',
    );
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
