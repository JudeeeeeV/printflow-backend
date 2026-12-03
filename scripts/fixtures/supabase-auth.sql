-- Minimal Supabase Auth schema for local PGlite migration tests.
create schema auth;
create table auth.users(id uuid primary key, email text, encrypted_password text, raw_app_meta_data jsonb default '{}', raw_user_meta_data jsonb default '{}', deleted_at timestamptz);
create table auth.sessions(id uuid primary key, user_id uuid references auth.users);
create function auth.jwt() returns jsonb language sql stable as $$select current_setting('request.jwt.claims',true)::jsonb$$;
create function auth.uid() returns uuid language sql stable as $$select (auth.jwt()->>'sub')::uuid$$;
