-- ==========================================================
--  Pupkin AI — обновление: отправка картинок в чат
--  Выполнить ОДИН раз в Supabase → SQL Editor → Run
-- ==========================================================

-- 1. У сообщения появляется список путей к картинкам
alter table public.messages
  add column if not exists image_paths text[] not null default '{}';

-- 2. Приватное хранилище для картинок
insert into storage.buckets (id, name, public)
values ('chat-images', 'chat-images', false)
on conflict (id) do nothing;

-- 3. Каждый пользователь видит, загружает и удаляет только свою папку (папка = его id)
drop policy if exists "chat images: read own" on storage.objects;
drop policy if exists "chat images: upload own" on storage.objects;
drop policy if exists "chat images: delete own" on storage.objects;

create policy "chat images: read own" on storage.objects
  for select to authenticated
  using (bucket_id = 'chat-images' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "chat images: upload own" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'chat-images' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "chat images: delete own" on storage.objects
  for delete to authenticated
  using (bucket_id = 'chat-images' and (storage.foldername(name))[1] = auth.uid()::text);
