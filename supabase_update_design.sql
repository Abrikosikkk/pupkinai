-- ==========================================================
--  Pupkin AI — обновление: иконки моделей
--  Выполнить ОДИН раз в Supabase → SQL Editor → Run
--  (требует, чтобы уже был выполнен supabase_update_expiry.sql)
-- ==========================================================

-- 1. Поле для иконки модели (картинка в виде ссылки или data URL)
alter table public.ai_models
  add column if not exists icon_url text;

-- 2. Список моделей теперь возвращает и иконку
drop function if exists public.list_available_models();

create function public.list_available_models()
returns table (id uuid, display_name text, model_id text, plan text, icon_url text)
language sql stable security definer set search_path = public as $$
  select m.id, m.display_name, m.model_id, m.plan, m.icon_url
  from public.ai_models m
  where public.plan_rank(m.plan) <= public.plan_rank(public.current_plan())
  order by m.created_at
$$;

grant execute on function public.list_available_models() to authenticated;
