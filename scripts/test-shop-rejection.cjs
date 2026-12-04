const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');

async function main() {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role;
      create type public.shop_verification as enum ('UNVERIFIED', 'PENDING_REVIEW', 'VERIFIED', 'REJECTED');
      create table public.shops (
        id uuid primary key, name text not null, verification_status public.shop_verification not null,
        business_permit_url text, ai_reasoning text
      );
    `);
    await db.exec(readFileSync('supabase/migrations/20261204010000_shop_rejection_notifications.sql', 'utf8'));

    const shop = randomUUID();
    const pending = "update public.shops set business_permit_url=$1, verification_status='PENDING_REVIEW', verification_rejection_reason=null where id=$2";
    const review = (permit, status, reason = null) =>
      db.query('select public.review_shop_application($1,$2,$3,$4) as saved', [shop, permit, status, reason])
        .then(({ rows }) => rows[0].saved);
    const claim = () => db.query('select * from public.claim_shop_rejection_email()').then(({ rows }) => rows[0]);
    const finish = (job, outcome) =>
      db.query('select public.finish_shop_rejection_email($1,$2,$3) as state', [job.id, job.claim_token, outcome])
        .then(({ rows }) => rows[0].state);
    const makeAvailable = (job) =>
      db.query("update printflow_private.shop_rejection_emails set available_at=now() - interval '1 minute' where id=$1", [job.id]);

    await db.query("insert into public.shops values($1,'Campus Print','PENDING_REVIEW','permit-new','Automated notes')", [shop]);
    await assert.rejects(review('permit-new', 'REJECTED', '   '));
    assert.equal(await review('permit-old', 'REJECTED', 'Wrong permit'), false);
    assert.equal(await claim(), undefined);

    // A failure to write the email job must roll back the shop decision.
    await db.exec("alter table printflow_private.shop_rejection_emails add constraint simulate_queue_error check (false)");
    await assert.rejects(review('permit-new', 'REJECTED', 'Unreadable permit'));
    await db.exec('alter table printflow_private.shop_rejection_emails drop constraint simulate_queue_error');
    assert.equal(await review('permit-new', 'REJECTED', 'Unreadable permit'), true);
    assert.equal(await review('permit-new', 'REJECTED', 'Duplicate'), false);
    assert.deepEqual(
      (await db.query('select verification_status, verification_rejection_reason, ai_reasoning from public.shops')).rows[0],
      { verification_status: 'REJECTED', verification_rejection_reason: 'Unreadable permit', ai_reasoning: 'Automated notes' },
    );

    const first = await claim();
    assert.equal(first.shop_id, shop);
    assert.equal(first.reason, 'Unreadable permit');
    assert.equal(await claim(), undefined);
    assert.equal(await finish(first, 'retry'), 'pending');
    assert.equal(await claim(), undefined);
    await makeAvailable(first);
    const retry = await claim();
    assert.equal(retry.id, first.id);
    assert.notEqual(retry.claim_token, first.claim_token);
    assert.equal(await finish(first, 'sent'), null);
    assert.equal(await finish(retry, 'sent'), 'sent');

    await db.query(pending, ['corrected-permit', shop]);
    assert.equal(await review('permit-new', 'REJECTED', 'Wrong application'), false);
    assert.equal(await review('corrected-permit', 'VERIFIED'), true);
    assert.equal(await claim(), undefined);

    await db.query(pending, ['another-submission', shop]);
    assert.equal(await review('another-submission', 'REJECTED', 'Permit expired'), true);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const job = await claim();
      assert.notEqual(job.id, first.id);
      assert.equal(job.reason, 'Permit expired');
      assert.equal(await finish(job, 'retry'), attempt === 5 ? 'failed' : 'pending');
      if (attempt < 5) await makeAvailable(job);
    }
    assert.equal(await claim(), undefined);

    for (const role of ['anon', 'authenticated']) {
      await db.exec(`set role ${role}`);
      await assert.rejects(claim(), /permission denied/);
      await assert.rejects(review('another-submission', 'VERIFIED'), /permission denied/);
      await assert.rejects(db.query('select * from printflow_private.shop_rejection_emails'), /permission denied/);
      await db.exec('reset role');
    }
    await db.exec('set role service_role');
    assert.equal(await claim(), undefined);
    console.log('Shop rejection SQL checks passed.');
  } finally {
    await db.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
