-- ==========================================================
--  Pupkin AI — бонус при регистрации (подписка на N дней)
--  Выполнить ОДИН раз в Supabase → SQL Editor → Run.
--  Выполнять после supabase_update_expiry.sql. Можно запускать повторно.
-- ==========================================================

-- 1. Настройка бонуса: одна строка (id = 1)
create table if not exists public.welcome_bonus (
  id int primary key default 1 check (id = 1),
  enabled boolean not null default true,
  plan text not null default 'ultra' check (plan in ('premium', 'ultra')),
  days int not null default 2 check (days between 1 and 365)
);

insert into public.welcome_bonus (id) values (1) on conflict (id) do nothing;

alter table public.welcome_bonus enable row level security;
-- Прямого доступа у пользователей нет: только через функции ниже

-- 2. Флаг «показать приветствие»: сколько дней бонус выдан и ещё не подтверждён
alter table public.profiles
  add column if not exists welcome_days int;

-- 3. При регистрации сразу выдаём подписку, если бонус включён
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  b record;
begin
  select w.enabled, w.plan, w.days into b from public.welcome_bonus w where w.id = 1;
  if found and b.enabled then
    insert into public.profiles (id, email, plan, plan_expires_at, welcome_days)
    values (new.id, new.email, b.plan, now() + make_interval(days => b.days), b.days);
  else
    insert into public.profiles (id, email) values (new.id, new.email);
  end if;
  return new;
end $$;

-- 4. Пользователь нажал «ОК» на приветствии
create or replace function public.ack_welcome_bonus()
returns void language sql security definer set search_path = public as $$
  update public.profiles set welcome_days = null where id = auth.uid();
$$;

-- 5. Админка: прочитать и сохранить настройки бонуса
create or replace function public.admin_get_welcome_bonus()
returns table (enabled boolean, plan text, days int)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Нет прав администратора';
  end if;
  return query select w.enabled, w.plan, w.days from public.welcome_bonus w where w.id = 1;
end $$;

create or replace function public.admin_set_welcome_bonus(p_enabled boolean, p_plan text, p_days int)
returns void language plpgsql security definer set search_path = public as $$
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
  update public.welcome_bonus
     set enabled = p_enabled, plan = p_plan, days = p_days
   where id = 1;
end $$;

grant execute on function public.ack_welcome_bonus() to authenticated;
grant execute on function public.admin_get_welcome_bonus() to authenticated;
grant execute on function public.admin_set_welcome_bonus(boolean, text, int) to authenticated;
