import { createClient } from 'npm:@supabase/supabase-js@2';

// Пробный период: отправка кода на почту и активация подписки после ввода кода.
// Секреты функции: RESEND_API_KEY (ключ сервиса писем), MAIL_FROM (адрес отправителя).
// SUPABASE_SERVICE_ROLE_KEY Supabase передаёт функции сам.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const CODE_TTL_MIN = 15;     // код действует 15 минут
const MAX_ATTEMPTS = 5;      // неверных попыток на один код
const COOLDOWN_SEC = 60;     // между отправками кода

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

async function sha256(text: string) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const auth = req.headers.get('Authorization');
  if (!auth) return json({ error: 'Войдите в аккаунт' }, 401);

  const url = Deno.env.get('SUPABASE_URL')!;
  const userClient = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: auth } },
  });
  const { data: { user }, error: uerr } = await userClient.auth.getUser();
  if (uerr || !user || !user.email) return json({ error: 'Сессия закончилась. Войдите заново.' }, 401);

  // Служебный клиент: заявки и профиль, недоступные пользователю напрямую
  const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false },
  });

  const body = await req.json().catch(() => ({} as any));

  // Пробный период можно использовать один раз
  const { data: used } = await admin.from('trial_requests')
    .select('id').eq('user_id', user.id).not('confirmed_at', 'is', null).limit(1);
  if (used?.length) return json({ error: 'Пробный период уже использован' }, 400);

  const { data: settings } = await admin.from('trial_settings').select('plan, enabled, days');

  if (body.action === 'request') {
    const plan = String(body.plan || '');
    const country = String(body.country || '').toUpperCase();
    const email = String(body.email || '').trim().toLowerCase();

    if (!['premium', 'ultra'].includes(plan)) return json({ error: 'Выберите тариф' }, 400);
    if (!/^[A-Z]{2}$/.test(country)) return json({ error: 'Выберите страну' }, 400);
    // Код отправляем только на почту аккаунта, чтобы нельзя было слать письма чужим адресам
    if (email !== user.email.toLowerCase()) {
      return json({ error: 'Введите ту почту, с которой вы зарегистрировались' }, 400);
    }

    const s = settings?.find((x: any) => x.plan === plan);
    if (!s?.enabled) {
      const seen = s ? (s.enabled ? 'включён' : 'выключен') : 'настройки не найдены';
      return json({ error: `Пробный период для ${plan} сейчас выключен (функция видит: ${seen})` }, 400);
    }

    const { data: prof } = await admin.from('profiles').select('plan, plan_expires_at').eq('id', user.id).single();
    const activePaid = prof && ['premium', 'ultra'].includes(prof.plan)
      && (!prof.plan_expires_at || new Date(prof.plan_expires_at) > new Date());
    if (activePaid) return json({ error: 'У вас уже есть активная подписка' }, 400);

    const { data: last } = await admin.from('trial_requests')
      .select('created_at').eq('user_id', user.id).order('created_at', { ascending: false }).limit(1);
    if (last?.[0] && Date.now() - new Date(last[0].created_at).getTime() < COOLDOWN_SEC * 1000) {
      return json({ error: 'Код уже отправлен. Подождите минуту и попробуйте снова.' }, 429);
    }

    const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
    const { error: ierr } = await admin.from('trial_requests').insert({
      user_id: user.id,
      plan,
      country,
      email,
      code_hash: await sha256(`${user.id}:${code}`),
      expires_at: new Date(Date.now() + CODE_TTL_MIN * 60000).toISOString(),
    });
    if (ierr) return json({ error: 'Не получилось создать запрос. Попробуйте позже.' }, 500);

    const mail = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${Deno.env.get('RESEND_API_KEY')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: Deno.env.get('MAIL_FROM') || 'Pupkin AI <onboarding@resend.dev>',
        to: [user.email],
        subject: 'Код подтверждения пробного периода Pupkin AI',
        html: `<p>Ваш код подтверждения пробного периода Pupkin AI:</p>
               <p style="font-size:28px;letter-spacing:4px"><b>${code}</b></p>
               <p>Код действует ${CODE_TTL_MIN} минут. Если это были не вы, просто проигнорируйте письмо.</p>`,
      }),
    });
    if (!mail.ok) return json({ error: 'Не получилось отправить письмо. Попробуйте позже.' }, 502);
    return json({ ok: true });
  }

  if (body.action === 'confirm') {
    const code = String(body.code || '').trim();
    const { data: reqs } = await admin.from('trial_requests')
      .select('*')
      .eq('user_id', user.id)
      .is('confirmed_at', null)
      .gt('expires_at', new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(1);
    const r = reqs?.[0];
    if (!r) return json({ error: 'Код не найден или истёк. Запросите новый.' }, 400);
    if (r.attempts >= MAX_ATTEMPTS) {
      return json({ error: 'Слишком много неверных попыток. Запросите новый код.' }, 429);
    }

    if ((await sha256(`${user.id}:${code}`)) !== r.code_hash) {
      await admin.from('trial_requests').update({ attempts: r.attempts + 1 }).eq('id', r.id);
      return json({ error: 'Неверный код' }, 400);
    }

    const s = settings?.find((x: any) => x.plan === r.plan);
    if (!s?.enabled) return json({ error: 'Пробный период сейчас выключен' }, 400);

    const expires = new Date(Date.now() + s.days * 86400000).toISOString();
    const { error: perr } = await admin.from('profiles')
      .update({ plan: r.plan, plan_expires_at: expires }).eq('id', user.id);
    if (perr) return json({ error: 'Не получилось активировать. Попробуйте позже.' }, 500);

    await admin.from('trial_requests').update({ confirmed_at: new Date().toISOString() }).eq('id', r.id);
    return json({ ok: true, plan: r.plan, days: s.days });
  }

  return json({ error: 'Неизвестное действие' }, 400);
});
