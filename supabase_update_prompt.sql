-- Системный промпт для каждой модели (задаёт администратор).
-- Выполнять в SQL Editor после supabase_update_admin.sql. Можно запускать повторно.

alter table public.ai_models add column if not exists system_prompt text;

-- Функция возвращает промпт вместе с ключом. Вызывается только из Edge Function.
drop function if exists public.get_model_credentials(uuid);

create or replace function public.get_model_credentials(p_model uuid)
returns table(base_url text, api_key text, model_id text, system_prompt text)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  m public.ai_models;
  v_rank int;
  v_need int;
begin
  if auth.uid() is null then
    raise exception 'Войдите в аккаунт';
  end if;

  select * into m from public.ai_models where id = p_model;
  if not found or not m.enabled then
    raise exception 'Эта модель сейчас отключена администратором';
  end if;

  v_rank := case public.current_plan() when 'ultra' then 3 when 'premium' then 2 when 'free' then 1 else 0 end;
  v_need := case m.plan when 'ultra' then 3 when 'premium' then 2 when 'free' then 1 else 9 end;

  if not public.is_admin() and v_rank < v_need then
    raise exception 'Нет доступа к этой модели';
  end if;

  return query select m.base_url, m.api_key, m.model_id, m.system_prompt;
end;
$$;

grant execute on function public.get_model_credentials(uuid) to authenticated;
