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

// Ошибка базы: показываем настоящую причину, а не делаем вид, что данных просто нет
const dbFail = (where: string, err: { message: string }) => {
  console.error(`trial: ${where}:`, err.message);
  return json({
    error: `Ошибка базы данных (${where}): ${err.message}. Если там «permission denied», выполните supabase_fix_trial_grants.sql в Supabase → SQL Editor.`,
  }, 500);
};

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
  const { data: used, error: usedErr } = await admin.from('trial_requests')
    .select('id').eq('user_id', user.id).not('confirmed_at', 'is', null).limit(1);
  if (usedErr) return dbFail('trial_requests', usedErr);
  if (used?.length) return json({ error: 'Пробный период уже использован' }, 400);

  // Настройки пробного периода. Сначала читаем служебным клиентом. Если у него нет прав на таблицу,
  // берём их через функцию get_trial_settings (она открыта для вошедших пользователей, так их видит и сайт).
  let settings: any[] | null = null;
  const direct = await admin.from('trial_settings').select('plan, enabled, days');
  if (!direct.error && direct.data) {
    settings = direct.data;
  } else {
    const viaRpc = await userClient.rpc('get_trial_settings');
    if (!viaRpc.error && viaRpc.data) {
      settings = viaRpc.data;
    } else {
      return dbFail('trial_settings', { message: direct.error?.message || viaRpc.error?.message || 'пустой ответ' });
    }
  }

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

    const s = settings.find((x: any) => x.plan === plan);
    if (!s) return json({ error: `Для тарифа ${plan} нет настроек пробного периода. Выполните supabase_fix_trial_grants.sql.` }, 400);
    if (!s.enabled) return json({ error: `Пробный период для ${plan} сейчас выключен администратором` }, 400);

    const { data: prof, error: profErr } = await admin.from('profiles').select('plan, plan_expires_at').eq('id', user.id).single();
    if (profErr) return dbFail('profiles', profErr);
    const activePaid = prof && ['premium', 'ultra'].includes(prof.plan)
      && (!prof.plan_expires_at || new Date(prof.plan_expires_at) > new Date());
    if (activePaid) return json({ error: 'У вас уже есть активная подписка' }, 400);

    const { data: last, error: lastErr } = await admin.from('trial_requests')
      .select('created_at').eq('user_id', user.id).order('created_at', { ascending: false }).limit(1);
    if (lastErr) return dbFail('trial_requests', lastErr);
    if (last?.[0] && Date.now() - new Date(last[0].created_at).getTime() < COOLDOWN_SEC * 1000) {
      return json({ error: 'Код уже отправлен. Подождите минуту и попробуйте снова.' }, 429);
    }

    // Без ключа почтового сервиса письмо отправить нельзя: говорим об этом сразу и не создаём заявку
    if (!Deno.env.get('RESEND_API_KEY')) {
      return json({ error: 'Письма не настроены: в секретах функции trial нет RESEND_API_KEY (Supabase → Edge Functions → Secrets).' }, 500);
    }

    const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
    const { data: created, error: ierr } = await admin.from('trial_requests').insert({
      user_id: user.id,
      plan,
      country,
      email,
      code_hash: await sha256(`${user.id}:${code}`),
      expires_at: new Date(Date.now() + CODE_TTL_MIN * 60000).toISOString(),
    }).select('id').single();
    if (ierr) return dbFail('trial_requests insert', ierr);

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
    }).catch((e: Error) => e);

    // Письмо не ушло: заявку удаляем, чтобы повторная попытка не упиралась в «код уже отправлен»,
    // а пользователю показываем настоящую причину от почтового сервиса.
    let mailError = '';
    if (mail instanceof Error) {
      mailError = `нет связи с почтовым сервисом: ${mail.message}`;
    } else if (!mail.ok) {
      const raw = await mail.text();
      let msg = raw.slice(0, 300);
      try { msg = JSON.parse(raw)?.message || msg; } catch { /* оставляем как есть */ }
      mailError = `Resend ответил ${mail.status}: ${msg}`;
      if (mail.status === 403 && /domain|testing|own email/i.test(msg)) {
        mailError += ' Адрес onboarding@resend.dev шлёт письма только владельцу аккаунта Resend. Подтвердите свой домен в Resend (раздел Domains) и задайте секрет MAIL_FROM, например: Pupkin AI <noreply@ваш-домен>.';
      } else if (mail.status === 401 || /api key/i.test(msg)) {
        mailError += ' Проверьте секрет RESEND_API_KEY.';
      } else if (mail.status === 422 && /from/i.test(msg)) {
        mailError += ' Проверьте секрет MAIL_FROM.';
      }
    }
    if (mailError) {
      console.error('trial: mail failed:', mailError);
      if (created?.id) await admin.from('trial_requests').delete().eq('id', created.id);
      return json({ error: `Не получилось отправить письмо. ${mailError}` }, 502);
    }
    return json({ ok: true });
  }

  if (body.action === 'confirm') {
    const code = String(body.code || '').trim();
    const { data: reqs, error: reqsErr } = await admin.from('trial_requests')
      .select('*')
      .eq('user_id', user.id)
      .is('confirmed_at', null)
      .gt('expires_at', new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(1);
    if (reqsErr) return dbFail('trial_requests', reqsErr);
    const r = reqs?.[0];
    if (!r) return json({ error: 'Код не найден или истёк. Запросите новый.' }, 400);
    if (r.attempts >= MAX_ATTEMPTS) {
      return json({ error: 'Слишком много неверных попыток. Запросите новый код.' }, 429);
    }

    if ((await sha256(`${user.id}:${code}`)) !== r.code_hash) {
      await admin.from('trial_requests').update({ attempts: r.attempts + 1 }).eq('id', r.id);
      return json({ error: 'Неверный код' }, 400);
    }

    const s = settings.find((x: any) => x.plan === r.plan);
    if (!s?.enabled) return json({ error: 'Пробный период сейчас выключен' }, 400);

    const expires = new Date(Date.now() + s.days * 86400000).toISOString();
    const { error: perr } = await admin.from('profiles')
      .update({ plan: r.plan, plan_expires_at: expires }).eq('id', user.id);
    if (perr) return dbFail('profiles update', perr);

    await admin.from('trial_requests').update({ confirmed_at: new Date().toISOString() }).eq('id', r.id);
    return json({ ok: true, plan: r.plan, days: s.days });
  }

  return json({ error: 'Неизвестное действие' }, 400);
});
