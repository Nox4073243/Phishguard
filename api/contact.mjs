// PhishGuard contact endpoint — POST /api/contact (Vercel Function).
// Required environment variable: RESEND_API_KEY (server-side only).
// Optional: CONTACT_FROM, a sender on a domain verified in Resend.

const TO = 'phishguard.team@hotmail.com';
const DEFAULT_FROM = 'PhishGuard Contact <onboarding@resend.dev>';

export const TYPES = {
  project: 'استفسار عن المشروع',
  feedback: 'ملاحظات واقتراحات',
  team: 'التواصل مع الفريق',
};
const LIMITS = { name: [2, 80], email: [6, 254], subject: [3, 120], message: [10, 2000] };
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/;

// Best-effort limit, kept per running instance. Generous because a whole
// exhibition hall can share one Wi-Fi address.
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 10;
const hits = new Map();

function limited(ip) {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const recent = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  if (recent.length >= MAX_PER_WINDOW) return true;
  recent.push(now);
  hits.set(ip, recent);
  return false;
}

const json = (status, body, headers = {}) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const fail = (status, code, extra) => json(status, { ok: false, code, ...extra });

const oneLine = v => String(v).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();

export function validate(data) {
  const clean = {
    name: oneLine(data.name ?? ''),
    email: String(data.email ?? '').trim(),
    type: String(data.type ?? ''),
    subject: oneLine(data.subject ?? ''),
    message: String(data.message ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim(),
  };
  const errors = {};
  for (const [field, [min, max]] of Object.entries(LIMITS)) {
    const n = clean[field].length;
    if (!n) errors[field] = 'required';
    else if (n < min) errors[field] = 'short';
    else if (n > max) errors[field] = 'long';
  }
  if (!errors.email && !EMAIL_RE.test(clean.email)) errors.email = 'invalid';
  if (!Object.hasOwn(TYPES, clean.type)) errors.type = 'required';
  return { clean, errors };
}

export async function handle(request, env = process.env) {
  if (request.method !== 'POST') return json(405, { ok: false, code: 'method' }, { Allow: 'POST' });

  // Browsers send Origin on POST; refuse other sites posting through visitors.
  const origin = request.headers.get('origin');
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host');
  if (origin) {
    let originHost = '';
    try { originHost = new URL(origin).host; } catch {}
    if (originHost !== host) return fail(403, 'origin');
  }
  if (!(request.headers.get('content-type') || '').startsWith('application/json')) return fail(415, 'format');

  const raw = await request.text();
  if (raw.length > 20000) return fail(413, 'too_large');
  let data;
  try { data = JSON.parse(raw); } catch { return fail(400, 'format'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return fail(400, 'format');

  // Spam traps: a hidden field people never fill, and a minimum time on the form.
  if (data.website) return fail(400, 'spam');
  if (!(Number(data.elapsed) >= 3000)) return fail(400, 'too_fast');

  const { clean, errors } = validate(data);
  if (Object.keys(errors).length) return fail(422, 'invalid', { errors });
  if ((clean.message.match(/https?:\/\/|www\./gi) || []).length > 5) return fail(400, 'spam');

  const ip = request.headers.get('x-real-ip') || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
  if (limited(ip)) return fail(429, 'rate_limited');

  if (!env.RESEND_API_KEY) {
    console.error('contact: RESEND_API_KEY is not set');
    return fail(503, 'not_configured');
  }

  const label = TYPES[clean.type];
  const headers = { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' };
  // Stops a retry of the same submission from sending a second email.
  if (/^[A-Za-z0-9-]{8,64}$/.test(data.id || '')) headers['Idempotency-Key'] = `contact/${data.id}`;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        from: env.CONTACT_FROM || DEFAULT_FROM,
        to: [TO],
        reply_to: clean.email,
        subject: `[PhishGuard · ${label}] ${clean.subject}`,
        text: `رسالة جديدة من صفحة التواصل في PhishGuard\n\nالاسم: ${clean.name}\nالبريد الإلكتروني: ${clean.email}\nنوع الرسالة: ${label}\nالموضوع: ${clean.subject}\n\n${clean.message}\n\n—\nتنبيه: البيانات أعلاه أدخلها زائر ولم يتم التحقق من هويته. احذر من أي روابط في الرسالة.`,
      }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !out.id) {
      console.error('contact: provider rejected', res.status, out.name, out.message);
      return fail(502, 'provider');
    }
    console.log('contact: accepted', out.id);
    return json(200, { ok: true, id: out.id });
  } catch (err) {
    console.error('contact: provider unreachable', err.name);
    return fail(502, 'provider');
  }
}

export default { fetch: request => handle(request) };
