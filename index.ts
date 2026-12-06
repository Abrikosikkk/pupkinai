// Supabase Edge Function: прокси к AI-моделям (обходит CORS, ключ не уходит в браузер)
import { createClient } from 'npm:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  // Клиент с токеном пользователя: функции БД сами проверят план через auth.uid()
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } },
  );

  let body: { model_uuid?: string; messages?: { role: string; content: string }[] };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Некорректный запрос' }, 400);
  }
  if (!body.model_uuid || !Array.isArray(body.messages)) {
    return json({ error: 'Не передана модель или сообщения' }, 400);
  }

  const { data: creds, error: credErr } = await supabase.rpc('get_model_credentials', {
    p_model: body.model_uuid,
  });
  if (credErr) return json({ error: credErr.message }, 403);
  const cred = creds?.[0];
  if (!cred) return json({ error: 'Нет доступа к этой модели' }, 403);

  let upstream: Response;
  try {
    upstream = await fetch(cred.base_url.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cred.api_key}`,
      },
      body: JSON.stringify({ model: cred.model_id, messages: body.messages }),
    });
  } catch (e) {
    return json({ error: 'Не удалось связаться с сервером модели: ' + (e as Error).message }, 502);
  }

  const data = await upstream.json().catch(() => ({}));
  if (!upstream.ok) {
    return json({ error: data?.error?.message || `Ошибка модели HTTP ${upstream.status}` }, 502);
  }
  const reply = data?.choices?.[0]?.message?.content;
  if (!reply) return json({ error: 'Пустой ответ от модели' }, 502);

  return json({ reply });
});
