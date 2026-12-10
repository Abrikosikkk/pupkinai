-- ==========================================================
--  Pupkin AI — исправление пробного периода
--  Ошибка: «Пробный период для ultra сейчас выключен (функция видит: настройки не найдены)»
--
--  Причина: Edge Function trial читает таблицы через роль service_role, а у неё нет прав
--  на таблицы trial_settings, trial_requests (Supabase больше не выдаёт их автоматически).
--  Запрос падал с «permission denied», и функция считала, что настроек нет.
--
--  Выполнить ОДИН раз в Supabase → SQL Editor → Run. Можно запускать повторно.
-- ==========================================================

grant usage on schema public to service_role;

-- Настройки и заявки пробного периода (с ними работает Edge Function trial)
grant select, insert, update, delete on public.trial_settings to service_role;
grant select, insert, update, delete on public.trial_requests to service_role;

-- Профиль: функция проверяет активную подписку и выдаёт пробный тариф
grant select, update on public.profiles to service_role;

-- На случай, если строк настроек нет совсем
insert into public.trial_settings (plan, enabled, days)
values ('premium', false, 7), ('ultra', false, 3)
on conflict (plan) do nothing;

-- Проверка: должно вернуться 2 строки (premium и ultra).
-- Включать и выключать пробный период, менять срок — в админке сайта, вкладка «Пробный период».
select plan, enabled, days from public.trial_settings order by plan;
