import { createClient } from 'npm:@supabase/supabase-js@2';

// Прокси между браузером и моделью. Ключи провайдера никогда не уходят в браузер.
// Ответ модели стримится: статусы, рассуждения (если провайдер их отдаёт) и текст.
// Также проверяет пользовательские MCP-серверы (action: 'test').

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const IMAGE_WINDOW = 4;     // картинки отправляем только в последних N сообщениях
const MAX_IMAGES_PER_MSG = 4;
const enc = new TextEncoder();

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

function toBase64(bytes: Uint8Array): string {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode(...bytes.subarray(i, i + CH));
  }
  return btoa(s);
}

// ---------- MCP ----------

function validateMcpUrl(raw: string) {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('Некорректный адрес сервера'); }
  if (u.protocol !== 'https:') throw new Error('Нужен адрес, который начинается с https://');
  const h = u.hostname;
  if (h === 'localhost' || h.endsWith('.local') || h.includes(':') || /^[\d.]+$/.test(h)) {
    throw new Error('Этот адрес нельзя использовать');
  }
}

async function mcpPost(url: string, token: string | null, sessionId: string | null, payload: unknown) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  return await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
}

// Читает ответ JSON-RPC: сервер может ответить обычным JSON или потоком SSE
async function readRpc(res: Response, id: number) {
  if (!res.ok) throw new Error(`сервер ответил HTTP ${res.status}`);
  const text = await res.text();
  const type = res.headers.get('content-type') || '';
  let msgs: any[] = [];
  if (type.includes('text/event-stream')) {
    for (const line of text.split('\n')) {
      if (line.startsWith('data:')) {
        try { msgs.push(JSON.parse(line.slice(5).trim())); } catch { /* пропускаем */ }
      }
    }
  } else if (text.trim()) {
    msgs = [JSON.parse(text)];
  }
  const hit = msgs.find((m) => m.id === id);
  if (!hit) throw new Error('сервер не вернул нужный ответ');
  if (hit.error) throw new Error(hit.error.message || 'ошибка MCP');
  return hit.result;
}

async function listMcpTools(url: string, token: string | null) {
  validateMcpUrl(url);
  const init = await mcpPost(url, token, null, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'pupkin-ai', version: '1.0' } },
  });
  const sessionId = init.headers.get('Mcp-Session-Id');
  await readRpc(init, 1);

  // Уведомление о готовности: ответа с телом обычно нет
  const note = await mcpPost(url, token, sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' });
  await note.body?.cancel();

  const list = await mcpPost(url, token, sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const result = await readRpc(list, 2);
  return (result?.tools || []).map((t: any) => ({ name: t.name, description: t.description || '' }));
}

// ---------- Сообщения для модели ----------

async function buildMessages(supabase: any, msgs: any[], status: (t: string) => void) {
  const firstImageIdx = Math.max(0, msgs.length - IMAGE_WINDOW);
  const imageCount = msgs.slice(firstImageIdx).reduce((n, m) => n + (m.image_paths?.length || 0), 0);
  if (imageCount) status(`Загружаю картинки (${imageCount})…`);

  const out: any[] = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const paths: string[] = Array.isArray(m.image_paths) ? m.image_paths.slice(0, MAX_IMAGES_PER_MSG) : [];

    if (!paths.length) {
      out.push({ role: m.role, content: m.content || '' });
      continue;
    }
    // Старые картинки не отправляем, только помечаем
    if (i < firstImageIdx) {
      out.push({ role: m.role, content: `${m.content || ''}\n[картинка из предыдущих сообщений]`.trim() });
      continue;
    }

    const parts: any[] = [];
    if (m.content) parts.push({ type: 'text', text: m.content });
    for (const p of paths) {
      const { data, error } = await supabase.storage.from('chat-images').download(p);
      if (error || !data) continue;
      const b64 = toBase64(new Uint8Array(await data.arrayBuffer()));
      parts.push({ type: 'image_url', image_url: { url: `data:${data.type || 'image/jpeg'};base64,${b64}` } });
    }
    out.push({ role: m.role, content: parts });
  }
  return out;
}

// ---------- Основной обработчик ----------

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const auth = req.headers.get('Authorization');
  if (!auth) return json({ error: 'Войдите в аккаунт' }, 401);

  // Клиент с правами самого пользователя: RLS и auth.uid() работают как надо
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: auth } } },
  );

  const { data: { user }, error: uerr } = await supabase.auth.getUser();
  if (uerr || !user) return json({ error: 'Сессия закончилась. Войдите заново.' }, 401);

  const body = await req.json().catch(() => ({} as any));

  // Проверка своего MCP-сервера
  if (body.action === 'test') {
    const { data: srv, error } = await supabase
      .from('mcp_servers').select('url, token').eq('id', body.server_id).single();
    if (error || !srv) return json({ error: 'Сервер не найден' }, 404);
    try {
      const tools = await listMcpTools(srv.url, srv.token);
      return json({ tools });
    } catch (e) {
      return json({ error: `Не получилось подключиться к серверу: ${(e as Error).message}` }, 200);
    }
  }

  // Проверка доступа к модели (до начала стрима, чтобы ошибку сразу увидеть)
  const { data: cred, error: cerr } = await supabase.rpc('get_model_credentials', { p_model: body.model_uuid });
  if (cerr) return json({ error: cerr.message }, 403);
  const model = Array.isArray(cred) ? cred[0] : cred;
  if (!model) return json({ error: 'Модель не найдена' }, 404);

  const msgs: any[] = Array.isArray(body.messages) ? body.messages : [];

  const stream = new ReadableStream({
    async start(controller) {
      const send = (o: unknown) => controller.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
      try {
        const out = await buildMessages(supabase, msgs, (text) => send({ type: 'status', text }));

        send({ type: 'status', text: 'Отправляю запрос модели…' });
        const res = await fetch(`${String(model.base_url).replace(/\/$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${model.api_key}` },
          body: JSON.stringify({ model: model.model_id, messages: out, stream: true }),
        });
        if (!res.ok || !res.body) {
          const t = await res.text();
          let detail = t.slice(0, 200);
          try { detail = JSON.parse(t)?.error?.message || detail; } catch { /* оставляем как есть */ }
          throw new Error(`HTTP ${res.status}: ${detail}`);
        }

        send({ type: 'status', text: 'Модель думает…' });
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let gotContent = false;

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            let d: any;
            try { d = JSON.parse(payload); } catch { continue; }
            const delta = d.choices?.[0]?.delta || {};
            // Разные провайдеры называют рассуждения по-разному
            const reasoning = delta.reasoning_content ?? delta.reasoning;
            if (reasoning) send({ type: 'reasoning', text: reasoning });
            if (delta.content) {
              gotContent = true;
              send({ type: 'content', text: delta.content });
            }
          }
        }

        if (!gotContent) throw new Error('Пустой ответ от модели');
        send({ type: 'done' });
      } catch (e) {
        send({ type: 'error', error: (e as Error).message });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: { ...CORS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
  });
});
