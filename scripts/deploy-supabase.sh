#!/bin/bash
# いつか帳の Edge Function をまとめて Supabase に置く（確認なし）。
#   使い方:  bash scripts/deploy-supabase.sh
#   先に一度だけ:  npx supabase login
set -e
cd "$(dirname "$0")/.."
REF=wntirdbenosymistamqg

npx --yes supabase functions deploy analyze-input --project-ref "$REF" --yes
npx --yes supabase functions deploy verify-purchase --project-ref "$REF" --yes
npx --yes supabase functions deploy delete-account --project-ref "$REF" --yes
npx --yes supabase functions deploy app-store-notifications --no-verify-jwt --project-ref "$REF" --yes
echo "完了：4つの関数を置きました"
