-- いつか帳 AI自動入力（画像認識・URL自動取得）の月間利用枠
-- Supabase ダッシュボード → SQL Editor にこのファイルの中身を貼って Run する（0001_init.sql のあと）。何度流しても壊れない。
--
-- 枠：無料は月10回、プラスは無制限（システム保護のため月500回で止める）。毎月1日 0:00（日本時間）に戻る。
-- 回数は Edge Function（analyze-input）だけが増減できる。端末から直接は書き換えられない。
-- 数え方：解析の前に1回分を確保し、失敗したら返す。成功（200）したときだけ減ったままになる。

-- 次のリセット日時（t の翌月1日 0:00 JST）
create or replace function public.ai_next_reset(t timestamptz default now()) returns timestamptz
language sql stable set search_path = public as $$
  select (date_trunc('month', t at time zone 'Asia/Tokyo') + interval '1 month') at time zone 'Asia/Tokyo';
$$;

alter table public.profiles add column if not exists ai_usage_count integer not null default 0;
alter table public.profiles add column if not exists ai_usage_reset_at timestamptz;
update public.profiles set ai_usage_reset_at = public.ai_next_reset(now()) where ai_usage_reset_at is null;
alter table public.profiles alter column ai_usage_reset_at set default public.ai_next_reset(now());
alter table public.profiles alter column ai_usage_reset_at set not null;

-- 1か月の上限（ここだけ直せば全体が変わる）
create or replace function public.ai_limit(plus boolean) returns integer
language sql immutable as $$ select case when plus then 500 else 10 end; $$;

-- その人の今月の状態。リセット日を過ぎていたら 0 に戻してから返す
create or replace function public.ai_state(u uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  p profiles;
  plus boolean;
begin
  insert into profiles (id) values (u) on conflict do nothing;
  update profiles set ai_usage_count = 0, ai_usage_reset_at = ai_next_reset(now())
    where id = u and ai_usage_reset_at <= now();
  select * into p from profiles where id = u;
  plus := p.plan = 'plus' and (p.plan_expires_at is null or p.plan_expires_at > now());
  return jsonb_build_object(
    'used', p.ai_usage_count,
    'limit', ai_limit(plus),
    'remaining', greatest(ai_limit(plus) - p.ai_usage_count, 0),
    'reset_at', p.ai_usage_reset_at,
    'plus', plus);
end $$;

-- 1回分を確保する。枠が残っていなければ ok=false（回数は変えない）
create or replace function public.ai_take(u uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s jsonb := ai_state(u);
  n int;
begin
  update profiles set ai_usage_count = ai_usage_count + 1
    where id = u and ai_usage_count < (s->>'limit')::int;
  get diagnostics n = row_count;
  return ai_state(u) || jsonb_build_object('ok', n > 0);
end $$;

-- 失敗したので確保した1回を返す（確保したときと同じ月のときだけ）
create or replace function public.ai_refund(u uuid, period timestamptz) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  update profiles set ai_usage_count = ai_usage_count - 1
    where id = u and ai_usage_reset_at = period and ai_usage_count > 0;
  return ai_state(u);
end $$;

-- アプリから：自分の今月の残り回数
create or replace function public.ai_quota() returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  return ai_state(auth.uid());
end $$;

-- アプリから：前に使っていたアカウント（端末の匿名ID）の今月の回数を引き継ぐ。
-- 増やす方向にしか動かないので、本人が呼んでも得をすることはない
create or replace function public.ai_carry(used integer, period timestamptz) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s jsonb;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  s := ai_state(auth.uid());
  update profiles set ai_usage_count = greatest(ai_usage_count, least(coalesce(used, 0), ai_limit((s->>'plus')::boolean)))
    where id = auth.uid() and ai_usage_reset_at = period;
  return ai_state(auth.uid());
end $$;

revoke execute on function public.ai_state, public.ai_take, public.ai_refund from public, anon, authenticated;
grant execute on function public.ai_state, public.ai_take, public.ai_refund to service_role;
revoke execute on function public.ai_quota, public.ai_carry from public, anon;
grant execute on function public.ai_quota, public.ai_carry to authenticated;
