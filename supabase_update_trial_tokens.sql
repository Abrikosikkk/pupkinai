-- Подсчёт токенов по пользователям, пробный период подписки.
-- Выполнять в SQL Editor после supabase_update_prompt.sql. Можно запускать повторно.

-- 1. Расход токенов ------------------------------------------------------------
create table if not exists public.token_usage (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  model_id text,
  prompt_tokens int not null default 0,
  completion_tokens int not null default 0,
  created_at timestamptz not null default now()
);

alter table public.token_usage enable row level security;
grant select, insert on public.token_usage to authenticated;
grant usage on sequence public.token_usage_id_seq to authenticated;

drop policy if exists "usage insert own" on public.token_usage;
create policy "usage insert own" on public.token_usage
  for insert to authenticated
  with check (user_id = auth.uid());

drop policy if exists "usage read own" on public.token_usage;
create policy "usage read own" on public.token_usage
  for select to authenticated
  using (user_id = auth.uid());

-- Сводка по всем пользователям для админа
drop function if exists public.admin_token_usage();

create or replace function public.admin_token_usage()
returns table(user_id uuid, email text, requests bigint, prompt_tokens bigint, completion_tokens bigint, total_tokens bigint)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Нет прав администратора';
  end if;

  return query
    select p.id,
           p.email::text,
           count(t.id)::bigint,
           coalesce(sum(t.prompt_tokens), 0)::bigint,
           coalesce(sum(t.completion_tokens), 0)::bigint,
           coalesce(sum(t.prompt_tokens + t.completion_tokens), 0)::bigint
    from public.profiles p
    left join public.token_usage t on t.user_id = p.id
    group by p.id, p.email
    order by 6 desc;
end;
$$;

grant execute on function public.admin_token_usage() to authenticated;

-- 2. Пробный период ---------------------------------------------------------------
create table if not exists public.trial_settings (
  plan text primary key check (plan in ('premium', 'ultra')),
  enabled boolean not null default false,
  days int not null default 7 check (days between 1 and 365)
);

insert into public.trial_settings (plan, enabled, days)
values ('premium', false, 7), ('ultra', false, 3)
on conflict (plan) do nothing;

alter table public.trial_settings enable row level security;
-- Прямого доступа у пользователей нет: только через функции ниже

-- Заявки на пробный период (код хранится в виде хеша). Доступ только у Edge Function trial.
create table if not exists public.trial_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  plan text not null,
  country text not null,
  email text not null,
  code_hash text not null,
  attempts int not null default 0,
  expires_at timestamptz not null,
  confirmed_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.trial_requests enable row level security;

create or replace function public.get_trial_settings()
returns table(plan text, enabled boolean, days int)
language sql
stable
security definer
set search_path = public
as $$
  select s.plan, s.enabled, s.days from public.trial_settings s order by s.plan;
$$;

grant execute on function public.get_trial_settings() to authenticated;

create or replace function public.admin_set_trial(p_plan text, p_enabled boolean, p_days int)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Нет прав администратора';
  end if;
  if p_plan not in ('premium', 'ultra') then
    raise exception 'Неизвестный тариф';
  end if;
  if p_days < 1 or p_days > 365 then
    raise exception 'Срок должен быть от 1 до 365 дней';
  end if;
  -- Создаём строку тарифа, если её нет, иначе настройка тихо не сохранится
  insert into public.trial_settings (plan, enabled, days)
  values (p_plan, p_enabled, p_days)
  on conflict (plan) do update set enabled = excluded.enabled, days = excluded.days;
end;
$$;

grant execute on function public.admin_set_trial(text, boolean, int) to authenticated;
