// NFR-PRIV-01: runs the real cleanup job against the real migrations in a
// disposable in-memory PostgreSQL, with an in-memory file store.
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
require('ts-node').register({ transpileOnly: true });
const { deleteExpiredOrderFiles, ORDER_FILE_RETENTION_DAYS } = require('../src/orders/order-file-retention.ts');
const { SupabaseService } = require('../src/supabase/supabase.service.ts');

const MIGRATION = 'supabase/migrations/20261203020000_order_file_retention.sql';

async function main() {
  const db = new PGlite();
  const student = randomUUID(), shop = randomUUID();
  const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const files = { assets: new Set(), receipts: new Set() };
  const errors = [];
  let storageFails = false;
  const supabase = {
    storagePath: SupabaseService.prototype.storagePath,
    getAdminClient: () => ({
      // Every call runs as the backend's own role, with its real privileges.
      async rpc(name, args) {
        const keys = Object.keys(args);
        await db.exec('set role service_role');
        try {
          const { rows } = await db.query(`select * from public.${name}(${keys.map((key, i) => `${key} => $${i + 1}`).join(', ')})`, Object.values(args));
          return { data: name.startsWith('list_') ? rows : Object.values(rows[0])[0], error: null };
        } catch (error) { return { data: null, error }; } finally { await db.exec('reset role'); }
      },
      storage: { from: (bucket) => ({ async remove(paths) {
        if (storageFails) return { data: null, error: new Error('offline') };
        for (const path of paths) files[bucket].delete(path);
        return { data: [], error: null };
      } }) },
    }),
  };
  const run = () => deleteExpiredOrderFiles(supabase, { log() {}, error: (message) => errors.push(message) });

  try {
    await db.exec(readFileSync('scripts/fixtures/supabase-auth.sql', 'utf8'));
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create type public.order_state as enum ('DRAFT','OPEN_INQUIRY','PROOF_APPROVED','AWAITING_PAYMENT',
        'AWAITING_PAYMENT_VERIFICATION','ESCALATED_DISPUTE','IN_PRODUCTION','PRINTED','EXPIRED');
      create table public.users(id uuid primary key, role text, first_name text, last_name text);
      create table public.shops(id uuid primary key, verification_status text);
      create table public.admins(id uuid primary key);
      create table public.orders(id uuid primary key default gen_random_uuid(), client_id uuid, shop_id uuid,
        state public.order_state default 'DRAFT', total numeric(12,2) default 15, created_at timestamptz default now(),
        updated_at timestamptz not null default now(), expires_at timestamptz, shop_rejection_reason text,
        dispute_reason text, page_count integer default 2, copies integer default 1, paper_size text default 'A4',
        print_color_mode text default 'BLACK_AND_WHITE', orientation text default 'PORTRAIT', order_name text);
      create table public.assets(id uuid primary key default gen_random_uuid(), order_id uuid references public.orders(id),
        file_url text not null, file_type text, dpi integer, original_filename text);
      create table public.payment_receipts(id uuid primary key default gen_random_uuid(), order_id uuid references public.orders(id),
        uploaded_by uuid, receipt_url text not null, reference_number text, verified boolean default false, created_at timestamptz default now());
      create table public.notifications(id uuid primary key default gen_random_uuid(), order_id uuid, clerk_id uuid, is_read boolean default false);
      create table public.print_jobs(id bigint generated always as identity primary key, order_id uuid, shop_id uuid,
        status text, created_at timestamptz default now(), updated_at timestamptz default now());
      create unique index print_jobs_one_active_per_order_idx on public.print_jobs(order_id) where status <> 'FAILED';
    `);
    for (const name of readdirSync('supabase/migrations').filter((file) => /^20261[12].*\.sql$/.test(file)).sort())
      await db.exec(readFileSync(`supabase/migrations/${name}`, 'utf8'));
    await db.exec(readFileSync(MIGRATION, 'utf8')); // Repeatable.
    await db.query("insert into public.users(id,role) values($1,'STUDENT'),($2,'CLERK')", [student, shop]);
    await db.query("insert into public.shops values($1,'VERIFIED')", [shop]);

    // Closed orders are built directly, so their age can be chosen.
    const closed = async (state, days, { payment = 'UNPAID', path, files: withFiles = true } = {}) => {
      const id = randomUUID();
      const document = path || `${student}/${id}/document.pdf`, receipt = `${student}/${id}/receipt.png`;
      await db.exec('alter table public.orders disable trigger user');
      await db.query(`insert into public.orders(id,client_id,shop_id,state,payment_method,payment_status,updated_at)
        values($1,$2,$3,$4,'GCASH',$5,now()-make_interval(days=>$6))`, [id, student, shop, state, payment, days]);
      await db.exec('alter table public.orders enable trigger user');
      await db.query(`insert into public.order_decisions(order_id,actor_id,actor_role,action,previous_status,new_status,created_at)
        values($1,$2,'STUDENT','CANCEL','{}','{}',now()-make_interval(days=>$3))`, [id, student, days]);
      if (withFiles) {
        await db.query("insert into public.assets(order_id,file_url,file_type,dpi) values($1,$2,'PDF',300)", [id, document]);
        await db.query('insert into public.payment_receipts(order_id,uploaded_by,receipt_url,reference_number) values($1,$2,$3,$4)', [id, student, receipt, 'REF-1']);
        files.assets.add(document); files.receipts.add(receipt);
      }
      return { id, document, receipt };
    };
    const present = (item) => [files.assets.has(item.document), files.receipts.has(item.receipt)];
    const marked = async (item) => Boolean(await one('select 1 from public.order_file_deletions where order_id=$1', [item.id]));

    const old = {};
    for (const state of ['COMPLETED', 'CANCELLED', 'REJECTED', 'EXPIRED']) old[state] = await closed(state, ORDER_FILE_RETENTION_DAYS + 1, { payment: state === 'COMPLETED' ? 'VERIFIED' : 'UNPAID' });
    const recent = await closed('COMPLETED', ORDER_FILE_RETENTION_DAYS - 1, { payment: 'VERIFIED' });
    const open = await closed('IN_PRODUCTION', 90, { payment: 'VERIFIED' });
    const unsettled = [];
    for (const payment of ['DISPUTED', 'REFUND_DUE', 'PENDING_VERIFICATION', 'REVIEW_REQUIRED']) unsettled.push(await closed('CANCELLED', 90, { payment }));
    // A refund recorded yesterday restarts the period for that order.
    const refunded = await closed('CANCELLED', 90, { payment: 'REFUNDED' });
    await db.query(`insert into public.order_decisions(order_id,actor_id,actor_role,action,previous_status,new_status,created_at)
      values($1,$2,'CLERK','RECORD_REFUND','{}','{}',now()-interval '1 day')`, [refunded.id, shop]);
    const shared = await closed('CANCELLED', 60, { path: open.document });
    const empty = await closed('CANCELLED', 60, { files: false });

    // Production has this table from an earlier workflow.
    await db.exec('create table public.order_revisions(order_id uuid, printable_path text not null, source_path text)');
    const revision = [`${student}/${old.COMPLETED.id}/old.pdf`, `${student}/${old.COMPLETED.id}/source.docx`];
    const printReady = `print-ready/${shop}/${old.COMPLETED.id}.pdf`;
    await db.query('insert into public.order_revisions values($1,$2,$3),($4,$5,null)', [old.COMPLETED.id, ...revision, recent.id, recent.document]);
    await db.query(`insert into public.print_jobs(order_id,shop_id,status,execution_mode,printable_path) values($1,$2,'MANUAL_STARTED','MANUAL',$3)`, [old.COMPLETED.id, shop, printReady]);
    for (const path of [...revision, printReady]) files.assets.add(path);

    const before = await one('select count(*)::int as orders, (select count(*)::int from public.order_decisions) as decisions from public.orders');
    storageFails = true;
    assert.equal(await run(), 1, 'Only the order without files can finish while storage is down');
    assert.equal(await marked(empty), true);
    assert.ok(errors.length > 0);
    assert.deepEqual(present(old.COMPLETED), [true, true]);
    assert.equal(await marked(old.COMPLETED), false, 'A failed deletion is never recorded as done');
    assert.equal((await one('select file_url from public.assets where order_id=$1', [old.COMPLETED.id])).file_url, old.COMPLETED.document);

    storageFails = false; errors.length = 0;
    assert.equal(await run(), 5);
    assert.deepEqual(errors, []);
    for (const [state, item] of Object.entries(old)) {
      assert.deepEqual(present(item), [false, false], `${state}: files are gone`);
      const order = await one('select state::text, total, order_name from public.orders where id=$1', [item.id]);
      assert.equal(order.state, state, 'The order record stays');
      assert.equal((await one('select file_url from public.assets where order_id=$1', [item.id])).file_url, '');
      const receipt = await one('select receipt_url, reference_number from public.payment_receipts where order_id=$1', [item.id]);
      assert.deepEqual(receipt, { receipt_url: '', reference_number: 'REF-1' }, 'The payment reference stays for reporting');
      assert.equal((await one('select file_count from public.order_file_deletions where order_id=$1', [item.id])).file_count, state === 'COMPLETED' ? 5 : 2);
    }
    for (const path of [...revision, printReady]) assert.equal(files.assets.has(path), false, 'Revisions and print-ready copies are gone');
    for (const item of [recent, open, refunded, ...unsettled]) {
      assert.deepEqual(present(item), [true, true], 'Recent, open and unsettled orders keep their files');
      assert.equal(await marked(item), false);
    }
    assert.deepEqual(present(shared), [true, false], 'A document an open order still uses is kept');
    assert.deepEqual(await one('select count(*)::int as orders, (select count(*)::int from public.order_decisions) as decisions from public.orders'), before);
    assert.equal(await run(), 0, 'A second run finds nothing');

    await assert.rejects(() => db.query('select * from public.list_expired_order_files(0)'), /at least one day/);
    assert.equal(Object.values(await one('select public.record_order_files_deleted($1,$2,1)', [recent.id, ORDER_FILE_RETENTION_DAYS]))[0], false, 'An order that is not due cannot be marked');
    assert.equal((await one("select relrowsecurity from pg_class where oid='public.order_file_deletions'::regclass")).relrowsecurity, true);
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`set role ${role}`);
      for (const sql of ['select * from public.order_file_deletions', 'select * from public.list_expired_order_files(30)',
        `select public.record_order_files_deleted('${recent.id}',30,1)`, 'select * from public.orders_past_file_retention(30)', 'select * from public.order_stored_files()'])
        await assert.rejects(() => db.query(sql), /permission denied/);
      await db.exec('reset role');
    }
    console.log(`Order file retention passed (${ORDER_FILE_RETENTION_DAYS} days): completed, cancelled, rejected and expired orders lose their files and keep their records; recent, open, disputed, refund-due and shared files are kept; failed deletions are retried; browser roles are denied.`);
  } finally { await db.close(); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
