-- ==========================================================
--  Pupkin AI — обновление: срок действия ключей и подписок
--  Выполнить ОДИН раз в Supabase → SQL Editor → Run
-- ==========================================================

-- 1. Срок подписки у пользователя и срок ключа в днях
alter table public.profiles
  add column if not exists plan_expires_at timestamptz;

alter table public.plan_keys
  add column if not exists duration_days int not null default 30
  check (duration_days between 1 and 3650);

-- 2. Актуальный план: если срок Premium/Ultra истёк, считаем как Free
create or replace function public.current_plan()
returns text language sql stable security definer set search_path = public as $$
  select case
           when p.plan in ('premium','ultra')
                and p.plan_expires_at is not null
                and p.plan_expires_at <= now() then 'free'
           else p.plan
         end
  from public.profiles p
  where p.id = auth.uid()
$$;

-- 3. Активация ключа: срок = (текущая дата или остаток подписки) + дни ключа
create or replace function public.redeem_plan_key(p_code text, p_plan text)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_plan text;
  v_days int;
begin
  if auth.uid() is null then raise exception 'Войдите в аккаунт'; end if;

  update public.plan_keys k
     set used_by = auth.uid(), used_at = now()
   where k.code = upper(trim(p_code)) and k.used_by is null and k.plan = p_plan
  returning k.plan, k.duration_days into v_plan, v_days;

  if v_plan is null then
    raise exception 'Ключ неверный, уже использован или не подходит к выбранному плану';
  end if;

  update public.profiles p
     set plan = v_plan,
         plan_expires_at = greatest(now(), coalesce(p.plan_expires_at, now()))
                           + make_interval(days => v_days)
   where p.id = auth.uid();

  return v_plan;
end $$;

-- 4. Доступные модели и доступ к ним считаются по актуальному плану
create or replace function public.list_available_models()
returns table (id uuid, display_name text, model_id text, plan text)
language sql stable security definer set search_path = public as $$
  select m.id, m.display_name, m.model_id, m.plan
  from public.ai_models m
  where public.plan_rank(m.plan) <= public.plan_rank(public.current_plan())
  order by m.created_at
$$;

create or replace function public.get_model_credentials(p_model uuid)
returns table (base_url text, api_key text, model_id text)
language sql stable security definer set search_path = public as $$
  select m.base_url, m.api_key, m.model_id
  from public.ai_models m
  where m.id = p_model
    and public.plan_rank(m.plan) <= public.plan_rank(public.current_plan())
$$;

grant execute on function public.current_plan() to authenticated;
