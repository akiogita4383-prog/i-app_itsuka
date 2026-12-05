-- サーバー（Edge Function）が使う service_role にテーブルの権限を付ける。
-- 新しい Supabase プロジェクトは SQL で作ったテーブルに自動で権限を付けないため、
-- 購入の反映（verify-purchase）・サーバー通知（app-store-notifications）・アカウント削除（delete-account）が
-- 「permission denied for table profiles / notebooks」で失敗する。
-- service_role はサーバーの中だけで使う鍵で、アプリには入っていない。何度実行しても同じ結果になる。

grant usage on schema public to service_role;
grant select, insert, update, delete on all tables in schema public to service_role;

-- これから作るテーブルにも付くようにする
alter default privileges in schema public grant select, insert, update, delete on tables to service_role;

notify pgrst, 'reload schema';
