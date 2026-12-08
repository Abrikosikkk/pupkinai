import { createClient } from 'npm:@supabase/supabase-js@2';

// Прокси между браузером и моделью. Ключи провайдера никогда не уходят в браузер.
// Без MCP-серверов ответ стримится. С MCP модель получает инструменты включённых серверов,
// вызовы инструментов идут через MCP и показываются в блоке «Думает».
// Поддерживаются продолжение после ошибки (body.resume), остановка (отмена потока),
// Effort по тарифу, режим Ai'S (только Premium) и пинг моделей (action: 'ping').

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const IMAGE_WINDOW = 4;     // картинки отправляем только в последних N сообщениях
const MAX_IMAGES_PER_MSG = 4;
const MAX_TOOL_ROUNDS = 6;  // сколько раз модель может вызвать инструменты за один ответ
const enc = new TextEncoder();

// Effort: уровни сайта и значения, которые уходят провайдеру.
// Если провайдер знает уровень 'max', замените здесь 'high' на 'max'.
const EFFORT_LEVELS = ['low', 'medium', 'high', 'max'];
const EFFORT_MAP: Record<string, string> = { low: 'low', medium: 'medium', high: 'high', max: 'high' };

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

// Effort, который разрешён тарифом: Free — нельзя, Premium — до high, Ultra — до max
function clampEffort(plan: string, raw: unknown): string | null {
  if (typeof raw !== 'string' || !EFFORT_LEVELS.includes(raw)) return null;
  const limit = plan === 'ultra' ? 'max' : plan === 'premium' ? 'high' : null;
  if (!limit) return null;
  const idx = Math.min(EFFORT_LEVELS.indexOf(raw), EFFORT_LEVELS.indexOf(limit));
  return EFFORT_MAP[EFFORT_LEVELS[idx]];
}

// ---------- MCP ----------

let rpcId = 0;
const nextId = () => ++rpcId;

type McpConn = { name: string; url: string; token: string | null; sessionId: string | null };

function validateMcpUrl(raw: string) {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('некорректный адрес сервера'); }
  if (u.protocol !== 'https:') throw new Error('нужен адрес, который начинается с https://');
  const h = u.hostname;
  if (h === 'localhost' || h.endsWith('.local') || h.includes(':') || /^[\d.]+$/.test(h)) {
    throw new Error('этот адрес нельзя использовать');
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
    signal: AbortSignal.timeout(20000),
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

async function mcpConnect(conn: McpConn) {
  validateMcpUrl(conn.url);
  const id = nextId();
  const init = await mcpPost(conn.url, conn.token, null, {
    jsonrpc: '2.0', id, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'pupkin-ai', version: '1.0' } },
  });
  conn.sessionId = init.headers.get('Mcp-Session-Id');
  await readRpc(init, id);
  // Уведомление о готовности: ответа с телом обычно нет
  const note = await mcpPost(conn.url, conn.token, conn.sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' });
  await note.body?.cancel();
}

async function mcpCall(conn: McpConn, method: string, params: unknown) {
  const id = nextId();
  const res = await mcpPost(conn.url, conn.token, conn.sessionId, { jsonrpc: '2.0', id, method, params });
  return await readRpc(res, id);
}

// Загружает инструменты всех включённых серверов и готовит их для модели
async function loadMcpTools(servers: any[], send: (o: unknown) => void) {
  const tools: any[] = [];
  const toolMap = new Map<string, { conn: McpConn; toolName: string }>();
  for (const s of servers) {
    const conn: McpConn = { name: s.name, url: s.url, token: s.token || null, sessionId: null };
    try {
      await mcpConnect(conn);
      const list = await mcpCall(conn, 'tools/list', {});
      const items: any[] = list?.tools || [];
      for (const t of items) {
        const fname = `t${tools.length}_${String(t.name).replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64);
        toolMap.set(fname, { conn, toolName: t.name });
        tools.push({
          type: 'function',
          function: {
            name: fname,
            description: t.description || '',
            parameters: t.inputSchema || { type: 'object', properties: {} },
          },
        });
      }
      send({ type: 'status', text: `Сервер «${s.name}»: инструментов ${items.length}` });
    } catch (e) {
      send({ type: 'status', text: `Сервер «${s.name}» не ответил: ${(e as Error).message}` });
    }
  }
  return { tools, toolMap };
}

// ---------- Модель ----------

async function providerFetch(model: any, body: Record<string, unknown>, signal?: AbortSignal, effort?: string | null) {
  const extra = effort ? { reasoning_effort: effort } : {};
  return await fetch(`${String(model.base_url).replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${model.api_key}` },
    body: JSON.stringify({ model: model.model_id, ...extra, ...body }),
    signal,
  });
}

// Сколько токенов потрачено в одном ответе (может складываться из нескольких запросов)
type Usage = { prompt: number; completion: number };
function addUsage(u: Usage, x: any) {
  if (!x) return;
  u.prompt += Number(x.prompt_tokens) || 0;
  u.completion += Number(x.completion_tokens) || 0;
}

async function providerError(res: Response) {
  const t = await res.text();
  let detail = t.slice(0, 200);
  try { detail = JSON.parse(t)?.error?.message || detail; } catch { /* оставляем как есть */ }
  return new Error(`HTTP ${res.status}: ${detail}`);
}

// Обычный стриминг без инструментов
async function streamPlain(model: any, convo: any[], send: (o: unknown) => void, signal: AbortSignal, effort: string | null, usage: Usage) {
  send({ type: 'status', text: 'Отправляю запрос модели…' });
  const res = await providerFetch(model, { messages: convo, stream: true, stream_options: { include_usage: true } }, signal, effort);
  if (!res.ok || !res.body) throw await providerError(res);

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
      if (d.usage) addUsage(usage, d.usage);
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
}

// Цикл с инструментами: модель вызывает MCP-инструменты, пока не даст ответ.
// После каждого раунда отправляем клиенту сообщения раунда (resume), чтобы при ошибке продолжить с них.
async function runWithTools(model: any, convo: any[], servers: any[], send: (o: unknown) => void, signal: AbortSignal, effort: string | null, usage: Usage) {
  send({ type: 'status', text: 'Подключаю MCP-серверы…' });
  const { tools, toolMap } = await loadMcpTools(servers, send);

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    send({ type: 'status', text: 'Модель думает…' });
    const res = await providerFetch(model, {
      messages: convo,
      stream: false,
      tools: tools.length ? tools : undefined,
    }, signal, effort);
    if (!res.ok) throw await providerError(res);
    const data: any = await res.json();
    addUsage(usage, data.usage);
    const msg = data?.choices?.[0]?.message;
    if (!msg) throw new Error('Пустой ответ от модели');

    const reasoning = msg.reasoning_content ?? msg.reasoning;
    if (reasoning) send({ type: 'reasoning', text: reasoning });

    if (msg.tool_calls?.length) {
      const roundMsgs: any[] = [];
      const assistantMsg = { role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls };
      convo.push(assistantMsg);
      roundMsgs.push(assistantMsg);

      for (const tc of msg.tool_calls) {
        const entry = toolMap.get(tc.function?.name);
        let result: string;
        if (!entry) {
          result = 'Инструмент не найден';
        } else {
          send({ type: 'status', text: `Вызываю «${entry.toolName}»…` });
          try {
            const args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
            const r = await mcpCall(entry.conn, 'tools/call', { name: entry.toolName, arguments: args });
            const text = (r?.content || []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
            result = (r?.isError ? 'Ошибка инструмента: ' : '') + (text || JSON.stringify(r));
            send({ type: 'status', text: `Ответ от «${entry.toolName}» получен` });
          } catch (e) {
            result = `Ошибка: ${(e as Error).message}`;
            send({ type: 'status', text: `«${entry.toolName}» не ответил` });
          }
        }
        const toolMsg = { role: 'tool', tool_call_id: tc.id, content: String(result).slice(0, 20000) };
        convo.push(toolMsg);
        roundMsgs.push(toolMsg);
      }
      send({ type: 'resume', messages: roundMsgs });
      continue;
    }

    const text = msg.content || '';
    if (!text) throw new Error('Пустой ответ от модели');
    send({ type: 'content', text });
    return;
  }
  throw new Error('Модель слишком долго вызывала инструменты');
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
      const conn: McpConn = { name: 'test', url: srv.url, token: srv.token || null, sessionId: null };
      await mcpConnect(conn);
      const list = await mcpCall(conn, 'tools/list', {});
      const tools = (list?.tools || []).map((t: any) => ({ name: t.name, description: t.description || '' }));
      return json({ tools });
    } catch (e) {
      return json({ error: `Не получилось подключиться к серверу: ${(e as Error).message}` }, 200);
    }
  }

  // Пинг моделей: время ответа провайдера и доступность (для выбора модели)
  if (body.action === 'ping') {
    const { data: list } = await supabase.rpc('list_available_models');
    const results: Record<string, { ms: number | null; ok: boolean }> = {};
    await Promise.all((list || []).map(async (m: any) => {
      const { data: c } = await supabase.rpc('get_model_credentials', { p_model: m.id });
      const cred = Array.isArray(c) ? c[0] : c;
      if (!cred) { results[m.id] = { ms: null, ok: false }; return; }
      const t0 = Date.now();
      try {
        const r = await fetch(`${String(cred.base_url).replace(/\/$/, '')}/models`, {
          headers: { 'Authorization': `Bearer ${cred.api_key}` },
          signal: AbortSignal.timeout(8000),
        });
        // ok: провайдер ответил и ключ принят (404 — адрес списка моделей не поддержан, но сервер живой)
        results[m.id] = { ms: Date.now() - t0, ok: r.ok || r.status === 404 };
        await r.body?.cancel();
      } catch {
        results[m.id] = { ms: null, ok: false };
      }
    }));
    return json({ results });
  }

  // Проверка доступа к модели (до начала стрима, чтобы ошибку сразу увидеть)
  const { data: cred, error: cerr } = await supabase.rpc('get_model_credentials', { p_model: body.model_uuid });
  if (cerr) return json({ error: cerr.message }, 403);
  const model = Array.isArray(cred) ? cred[0] : cred;
  if (!model) return json({ error: 'Модель не найдена' }, 404);

  // Тариф: ограничивает Effort и доступ к режиму Ai'S
  const { data: planRaw } = await supabase.rpc('current_plan');
  const plan: string = planRaw || 'none';
  if (body.ais && plan !== 'premium' && plan !== 'ultra') {
    return json({ error: "Режим Ai'S доступен с подписки Premium" }, 403);
  }
  const effort = clampEffort(plan, body.effort);

  // Включённые MCP-серверы пользователя (RLS отдаёт только свои)
  const { data: servers } = await supabase
    .from('mcp_servers').select('name, url, token').eq('enabled', true);
  const mcpServers: any[] = servers || [];

  const msgs: any[] = Array.isArray(body.messages) ? body.messages : [];
  // То, что уже получилось в этом ответе до ошибки (сообщения инструментов и частичный текст)
  const resumeIn: any[] = Array.isArray(body.resume)
    ? body.resume.filter((m: any) => m && (m.role === 'assistant' || m.role === 'tool'))
    : [];

  const ac = new AbortController();
  const usage: Usage = { prompt: 0, completion: 0 };

  const stream = new ReadableStream({
    async start(controller) {
      const send = (o: unknown) => {
        try { controller.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`)); } catch { /* клиент уже ушёл */ }
      };
      try {
        const out = await buildMessages(supabase, msgs, (text) => send({ type: 'status', text }));
        // Системный промпт модели (задаёт администратор) идёт первым и пользователь его не видит
        const sys = model.system_prompt
          ? [{ role: 'system', content: String(model.system_prompt) }]
          : [];
        const convo: any[] = [...sys, ...out, ...resumeIn];

        // Если ответ уже начался, просим модель продолжить, а не начинать заново
        const last = resumeIn[resumeIn.length - 1];
        if (last && last.role === 'assistant' && typeof last.content === 'string' && last.content && !last.tool_calls) {
          // Напоминаем инструкцию модели, чтобы продолжение не потеряло её
          const reminder = model.system_prompt ? ` Соблюдай инструкцию: ${String(model.system_prompt)}` : '';
          convo.push({ role: 'user', content: `Продолжи ответ с того места, где остановился, не повторяя уже написанное.${reminder}` });
        }

        if (mcpServers.length) {
          await runWithTools(model, convo, mcpServers, send, ac.signal, effort, usage);
        } else {
          await streamPlain(model, convo, send, ac.signal, effort, usage);
        }
        send({ type: 'done' });
      } catch (e) {
        send({ type: 'error', error: (e as Error).message });
      } finally {
        // Записываем расход токенов (ошибку записи не показываем пользователю)
        if (usage.prompt + usage.completion > 0) {
          await supabase.from('token_usage').insert({
            user_id: user.id,
            model_id: String(model.model_id),
            prompt_tokens: usage.prompt,
            completion_tokens: usage.completion,
          });
        }
        try { controller.close(); } catch { /* уже закрыт */ }
      }
    },
    cancel() {
      // Пользователь нажал «Остановить» и закрыл соединение: останавливаем запрос к модели
      ac.abort();
    },
  });

  return new Response(stream, {
    headers: { ...CORS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
  });
});
