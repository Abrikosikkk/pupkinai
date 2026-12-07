-- Обновление: отключение моделей, бан пользователей, управление подписками, свои MCP-серверы.
-- Выполнять в SQL Editor после supabase_setup.sql, supabase_update_expiry.sql,
-- supabase_update_design.sql и supabase_update_images.sql. Можно запускать повторно.

-- 1. Новые поля ---------------------------------------------------------------
alter table public.profiles add column if not exists banned boolean not null default false;
alter table public.ai_models add column if not exists enabled boolean not null default true;

-- 2. Свои MCP-серверы пользователя ------------------------------------------------
create table if not exists public.mcp_servers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 60),
  url text not null check (url ~* '^https://'),
  token text,
  enabled boolean not null default true,
  created_at timestamptz not null default now()
);

alter table public.mcp_servers enable row level security;
grant select, insert, update, delete on public.mcp_servers to authenticated;

drop policy if exists "mcp own" on public.mcp_servers;
create policy "mcp own" on public.mcp_servers
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- 3. Админ видит всех пользователей и управляет моделями ----------------------------
drop policy if exists "profiles admin read" on public.profiles;
create policy "profiles admin read" on public.profiles
  for select to authenticated
  using (public.is_admin());

drop policy if exists "ai_models admin all" on public.ai_models;
create policy "ai_models admin all" on public.ai_models
  for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- 4. Текущий тариф: забаненные пользователи получают 'none' ------------------------
create or replace function public.current_plan()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when p.banned then 'none'
    when p.plan in ('premium', 'ultra') and p.plan_expires_at is not null and p.plan_expires_at <= now() then 'free'
    else p.plan
  end
  from public.profiles p
  where p.id = auth.uid();
$$;

grant execute on function public.current_plan() to authenticated;

-- 5. Список моделей: только включённые и доступные тарифу -----------------------------
drop function if exists public.list_available_models();

create or replace function public.list_available_models()
returns table(id uuid, display_name text, model_id text, plan text, icon_url text)
language sql
stable
security definer
set search_path = public
as $$
  select m.id, m.display_name, m.model_id, m.plan, m.icon_url
  from public.ai_models m
  where m.enabled
    and (
      public.is_admin()
      or (case public.current_plan() when 'ultra' then 3 when 'premium' then 2 when 'free' then 1 else 0 end)
         >= (case m.plan when 'ultra' then 3 when 'premium' then 2 when 'free' then 1 else 9 end)
    )
  order by m.display_name;
$$;

grant execute on function public.list_available_models() to authenticated;

-- 6. Ключи модели: отключённые и недоступные тарифу модели не отдаём -------------------
drop function if exists public.get_model_credentials(uuid);

create or replace function public.get_model_credentials(p_model uuid)
returns table(base_url text, api_key text, model_id text)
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

  return query select m.base_url, m.api_key, m.model_id;
end;
$$;

grant execute on function public.get_model_credentials(uuid) to authenticated;

-- 7. Действия администратора -------------------------------------------------------
create or replace function public.admin_set_subscription(p_user uuid, p_plan text, p_days int)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Нет прав администратора';
  end if;
  if p_plan not in ('free', 'premium', 'ultra') then
    raise exception 'Неизвестный тариф';
  end if;

  if p_plan = 'free' or p_days <= 0 then
    update public.profiles set plan = 'free', plan_expires_at = null where id = p_user;
  else
    update public.profiles
      set plan = p_plan, plan_expires_at = now() + make_interval(days => p_days)
      where id = p_user;
  end if;
end;
$$;

create or replace function public.admin_set_ban(p_user uuid, p_banned boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Нет прав администратора';
  end if;
  if p_user = auth.uid() then
    raise exception 'Нельзя заблокировать себя';
  end if;
  update public.profiles set banned = p_banned where id = p_user;
end;
$$;

create or replace function public.admin_set_admin(p_user uuid, p_admin boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Нет прав администратора';
  end if;
  if p_user = auth.uid() and not p_admin then
    raise exception 'Нельзя забрать права у себя';
  end if;
  update public.profiles set admin = p_admin where id = p_user;
end;
$$;

grant execute on function public.admin_set_subscription(uuid, text, int) to authenticated;
grant execute on function public.admin_set_ban(uuid, boolean) to authenticated;
grant execute on function public.admin_set_admin(uuid, boolean) to authenticated;
