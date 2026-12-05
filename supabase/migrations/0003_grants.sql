-- ログインした人（authenticated）にテーブルの権限を付ける。
-- 新しい Supabase プロジェクトは SQL で作ったテーブルに自動で権限を付けないため、0001 だけでは
-- 「permission denied for table ...」になり共有帳が動かない。
-- 誰がどの行を読み書きできるかは 0001 の行レベルセキュリティ（policy）がそのまま守る。
-- 何度実行しても同じ結果になる。

grant usage on schema public to authenticated;

-- profiles：読むだけ（表示名の更新は 0001 の列単位の権限）
grant select on public.profiles to authenticated;

-- notebooks：読むだけ（名前の更新は 0001 の列単位の権限。作成・削除は関数経由）
grant select on public.notebooks to authenticated;

-- members：読むだけ（書き込みは関数経由）
grant select on public.members to authenticated;

-- categories：メンバーなら追加・変更・削除できる
grant select, insert, update, delete on public.categories to authenticated;

-- items：追加・編集はできるが物理削除はしない（削除は soft_delete_item 経由）
grant select, insert, update on public.items to authenticated;

-- reviews：自分の分を書ける
grant select, insert, update, delete on public.reviews to authenticated;

-- policy の中で使う関数
grant execute on function public.is_member(uuid), public.is_owner(uuid), public.is_plus() to authenticated;

-- PostgREST に変更を知らせる
notify pgrst, 'reload schema';
