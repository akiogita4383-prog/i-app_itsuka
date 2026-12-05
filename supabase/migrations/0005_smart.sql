-- スマート通知（v2.0）：共有帳のメモに場所・追跡の情報を持たせ、値下がりの監視表を作る。
-- 何度実行しても同じ結果になる。
-- ※ アプリの新しい版（共有帳で geo / tracking を送る版）を配る前に実行すること。

-- ============================================================
-- 1. 共有帳のメモ（items）に列を足す
--    geo      : { lat, lng, radius, notify, query }   近くに来たら通知
--    tracking : { type: 'price'|'release', targetValue, currentPrice, notify }   値下がり・公開日の通知
--    最後に通知した日時（lastNotifiedAt）は端末ごとに持つので、ここには入れない
-- ============================================================
alter table public.items add column if not exists geo jsonb;
alter table public.items add column if not exists tracking jsonb;

-- ============================================================
-- 2. 値下がりの監視（price_watchers）
--    メモ全体はサーバーに送らない。監視を ON にした商品の URL と価格だけを、本人と通知先にひもづけて置く
-- ============================================================
create table if not exists public.price_watchers (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  item_local_id   text not null,                 -- アプリ側のメモID
  notebook_id     text not null default 'personal', -- 'personal' か共有帳の id（通知をタップしたときに開く帳）
  title           text not null default '',
  url             text not null,
  initial_price   integer not null check (initial_price > 0),
  last_price      integer not null check (last_price > 0),
  device_token    text not null,                 -- APNs の宛先
  is_active       boolean not null default true, -- メモが「やった」・削除・通知 OFF になったら false
  last_checked_at timestamptz,
  fail_count      integer not null default 0,    -- 価格を読めなかった回数（続いたら止める）
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (user_id, item_local_id)
);
create index if not exists price_watchers_active on public.price_watchers (is_active, last_checked_at);

alter table public.price_watchers enable row level security;
drop policy if exists price_watchers_own on public.price_watchers;
create policy price_watchers_own on public.price_watchers for all
  using (user_id = auth.uid()) with check (user_id = auth.uid());

grant select, insert, update, delete on public.price_watchers to authenticated;
grant select, insert, update, delete on public.price_watchers to service_role;

notify pgrst, 'reload schema';
