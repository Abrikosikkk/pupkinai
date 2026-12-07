// Supabase Edge Function: прокси к AI-моделям (обходит CORS, ключ не уходит в браузер)
// Поддерживает картинки: они берутся из приватного хранилища chat-images от имени пользователя.
import { createClient } from 'npm:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// Сколько последних сообщений отправляем с картинками (старые картинки заменяем текстом, чтобы не тратить лимиты)
const IMAGE_WINDOW = 4;

type InMsg = { role: string; content: string; image_paths?: string[] };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function buildContent(
  supabase: ReturnType<typeof createClient>,
  m: InMsg,
  withImages: boolean,
) {
  const paths = m.image_paths ?? [];
  if (!paths.length) return m.content;

  if (!withImages) {
    return (m.content ? m.content + '\n' : '') + '[картинка из предыдущих сообщений]';
  }

  const parts: unknown[] = [];
  if (m.content) parts.push({ type: 'text', text: m.content });
  for (const path of paths) {
    const { data, error } = await supabase.storage.from('chat-images').download(path);
    if (error || !data) throw new Error('Не удалось загрузить картинку из чата');
    const b64 = toBase64(new Uint8Array(await data.arrayBuffer()));
    parts.push({ type: 'image_url', image_url: { url: `data:${data.type || 'image/jpeg'};base64,${b64}` } });
  }
  return parts;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  // Клиент с токеном пользователя: функции БД и правила хранилища проверяют план и владельца
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } },
  );

  let body: { model_uuid?: string; messages?: InMsg[] };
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

  let messages: unknown[];
  try {
    const list = body.messages;
    messages = await Promise.all(list.map((m, i) =>
      buildContent(supabase, m, i >= list.length - IMAGE_WINDOW).then(content => ({ role: m.role, content }))
    ));
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }

  let upstream: Response;
  try {
    upstream = await fetch(cred.base_url.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cred.api_key}`,
      },
      body: JSON.stringify({ model: cred.model_id, messages }),
    });
  } catch (e) {
    return json({ error: 'Не удалось связаться с сервером модели: ' + (e as Error).message }, 502);
  }

  const data = await upstream.json().catch(() => ({}));
  if (!upstream.ok) {
    return json({ error: data?.error?.message || `HTTP ${upstream.status}` }, 502);
  }
  const reply = data?.choices?.[0]?.message?.content;
  if (!reply) return json({ error: 'Пустой ответ' }, 502);

  return json({ reply });
});
