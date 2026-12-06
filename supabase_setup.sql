-- ==========================================================
--  Pupkin AI — настройка базы Supabase
--  Запустите ЦЕЛИКОМ в Supabase → SQL Editor → Run
-- ==========================================================

-- 1. Профили пользователей (план и флаг администратора)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  plan text not null default 'none' check (plan in ('none','free','premium','ultra')),
  admin boolean not null default false
);

-- Автоматическое создание профиля при регистрации
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email) values (new.id, new.email);
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 2. AI-модели (URL и ключи видны только админу)
create table if not exists public.ai_models (
  id uuid primary key default gen_random_uuid(),
  display_name text not null,
  base_url text not null,
  model_id text not null,
  api_key text not null,
  plan text not null check (plan in ('free','premium','ultra')),
  created_at timestamptz not null default now()
);

-- 3. Ключи активации Premium / Ultra
create table if not exists public.plan_keys (
  code text primary key,
  plan text not null check (plan in ('premium','ultra')),
  used_by uuid references public.profiles(id) on delete set null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

-- 4. Чаты и сообщения
create table if not exists public.chats (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  title text not null default 'Новый чат',
  created_at timestamptz not null default now()
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.chats(id) on delete cascade,
  role text not null check (role in ('user','assistant')),
  content text not null,
  created_at timestamptz not null default now()
);

-- 5. Вспомогательные функции
create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select p.admin from public.profiles p where p.id = auth.uid()), false)
$$;

create or replace function public.plan_rank(p text)
returns int language sql immutable as $$
  select case p when 'free' then 1 when 'premium' then 2 when 'ultra' then 3 else 0 end
$$;

-- 6. Row Level Security
alter table public.profiles  enable row level security;
alter table public.ai_models enable row level security;
alter table public.plan_keys enable row level security;
alter table public.chats     enable row level security;
alter table public.messages  enable row level security;

-- Профиль: читать свой (или админ — любой). Менять через клиент нельзя:
-- план меняется только функциями ниже, admin — только вручную в SQL.
create policy "profiles: read own or admin" on public.profiles
  for select using (id = auth.uid() or public.is_admin());

create policy "ai_models: admin only" on public.ai_models
  for all using (public.is_admin()) with check (public.is_admin());

create policy "plan_keys: admin only" on public.plan_keys
  for all using (public.is_admin()) with check (public.is_admin());

create policy "chats: owner only" on public.chats
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

create policy "messages: owner only" on public.messages
  for all using (
    exists (select 1 from public.chats c where c.id = messages.chat_id and c.user_id = auth.uid())
  ) with check (
    exists (select 1 from public.chats c where c.id = messages.chat_id and c.user_id = auth.uid())
  );

-- 7. Функции для пользователей

-- Выбор бесплатного плана (только если план ещё не выбран)
create or replace function public.choose_free_plan()
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Войдите в аккаунт'; end if;
  update public.profiles set plan = 'free' where id = auth.uid() and plan = 'none';
end $$;

-- Активация ключа Premium / Ultra
create or replace function public.redeem_plan_key(p_code text, p_plan text)
returns text language plpgsql security definer set search_path = public as $$
declare v_plan text;
begin
  if auth.uid() is null then raise exception 'Войдите в аккаунт'; end if;

  update public.plan_keys k
     set used_by = auth.uid(), used_at = now()
   where k.code = upper(trim(p_code)) and k.used_by is null and k.plan = p_plan
  returning k.plan into v_plan;

  if v_plan is null then
    raise exception 'Ключ неверный, уже использован или не подходит к выбранному плану';
  end if;

  update public.profiles set plan = v_plan where id = auth.uid();
  return v_plan;
end $$;

-- Список моделей, доступных текущему пользователю (без ключей)
create or replace function public.list_available_models()
returns table (id uuid, display_name text, model_id text, plan text)
language sql stable security definer set search_path = public as $$
  select m.id, m.display_name, m.model_id, m.plan
  from public.ai_models m
  join public.profiles p on p.id = auth.uid()
  where public.plan_rank(m.plan) <= public.plan_rank(p.plan)
  order by m.created_at
$$;

-- Данные для запроса к модели (только если план пользователя позволяет)
create or replace function public.get_model_credentials(p_model uuid)
returns table (base_url text, api_key text, model_id text)
language sql stable security definer set search_path = public as $$
  select m.base_url, m.api_key, m.model_id
  from public.ai_models m
  join public.profiles p on p.id = auth.uid()
  where m.id = p_model
    and public.plan_rank(m.plan) <= public.plan_rank(p.plan)
$$;

grant execute on function public.choose_free_plan()                 to authenticated;
grant execute on function public.redeem_plan_key(text, text)        to authenticated;
grant execute on function public.list_available_models()            to authenticated;
grant execute on function public.get_model_credentials(uuid)        to authenticated;

-- ==========================================================
--  ВЫДАЧА АДМИНКИ (после регистрации своего аккаунта)
--  Подставьте свою почту и выполните:
-- ==========================================================
-- update public.profiles set admin = true where email = 'you@example.com';
