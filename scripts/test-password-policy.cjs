const { PGlite } = require('@electric-sql/pglite');
const assert = require('node:assert/strict');
const fs = require('node:fs');

async function main() {
  const db = new PGlite();
  try {
    await db.exec(fs.readFileSync('scripts/fixtures/supabase-auth.sql', 'utf8'));
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create schema storage;
      create table public.example(id int);
      insert into public.example values(1);
      alter table public.example enable row level security;
      create policy existing_select on public.example for select to authenticated using(true);
      grant select on public.example to authenticated;
      insert into auth.users(id,email,encrypted_password) values('aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa','legacy@example.test','legacy-hash');
    `);
    await db.exec(fs.readFileSync('supabase/migrations/20261203030000_password_policy_sessions.sql','utf8'));
    const scalar = async (sql, params=[]) => Object.values((await db.query(sql,params)).rows[0])[0];
    const id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', sid='bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
    const email='new@example.test', newId='cccccccc-cccc-4ccc-cccc-cccccccccccc';
    const descriptor = e => scalar('select public.pf_password_descriptor($1)', [e]);
    const access = action => scalar('select public.pf_session_access($1,$2,$3)', [sid,id,action]);
    assert.equal(await descriptor('legacy@example.test'),'legacy');
    await db.exec('update printflow_private.password_rollout set enforce=true');
    await assert.rejects(db.query('insert into auth.users(id,email,encrypted_password) values($1,$2,$3)',[newId,email,'hash']));
    await db.query('select public.pf_prepare_signup($1,$2,$3)',[email,sid,'descriptor1']);
    await db.query('insert into auth.users(id,email,encrypted_password,raw_user_meta_data) values($1,$2,$3,$4)',[newId,email,'hash',{pf_ticket:sid}]);
    assert.equal(await descriptor(email),'descriptor1');
    await assert.rejects(db.query('update auth.users set encrypted_password=$1 where id=$2',['unapproved',newId]));
    await db.transaction(async tx => {
      await tx.query('update auth.users set raw_app_meta_data=$1 where id=$2',[{pf_credential:'descriptor2'},newId]);
      await tx.query('update auth.users set encrypted_password=$1 where id=$2',['replacement',newId]);
    });
    assert.equal(await descriptor(email),'descriptor2');
    await db.query('insert into auth.sessions values($1,$2)',[sid,id]);
    assert.equal(await access('check'),false);
    await db.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify({sub:id,session_id:sid})]);
    const readAsUser = async () => db.transaction(async tx => {
      await tx.exec('set local role authenticated');
      return (await tx.query('select * from public.example')).rows.length;
    });
    assert.equal(await readAsUser(),0);
    assert.equal(await scalar('select public.pf_session_access($1,$2,$3)',[sid,newId,'approve']),false);
    assert.equal(await access('approve'),true);
    assert.equal(await readAsUser(),1);
    await access('revoke');
    assert.equal(await readAsUser(),0);
    assert.equal(await scalar("select has_function_privilege('authenticated','public.pf_session_access(uuid,uuid,text)','execute')"),false);
    console.log('Password enrollment, legacy compatibility, managed updates, session ownership, and RLS checks passed.');
  } finally { await db.close(); }
}
main().catch(error => {console.error(error.message); process.exitCode=1;});
