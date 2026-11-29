// End-to-end proof against a real API process (worker loop on), local Postgres, local LiveKit and a
// local mail stub. Run through scripts/e2e-local.sh. Nothing leaves this machine: Resend points at the
// stub, Stripe is never called (the webhook is signed locally with a throwaway secret).
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdirSync, writeFileSync, appendFileSync, createWriteStream } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { connect } from '../src/db.js';
import { signStripePayload } from '../src/stripe.js';

const OUT = new URL('../e2e-artifacts/', import.meta.url).pathname;
const API = 'http://127.0.0.1:3150'; // fixed: livekit.yaml sends webhooks here
const STUB_PORT = 3199, SITE_PORT = 3160, SITE = `http://127.0.0.1:${SITE_PORT}`;
const PLAYWRIGHT = process.env.PLAYWRIGHT_CORE ?? '/usr/local/lib/t3-deploy/node_modules/playwright-core/index.mjs';
const CHROME = process.env.CHROME ?? '/usr/bin/google-chrome';
const LEAD_MS = Number(process.env.E2E_LEAD_MS ?? 4 * 60_000); // webinar starts this long after the script starts
const RESEND_THROTTLE_MS = 2 * 60_000; // keep in step with src/mail.ts

if (process.env.DATABASE_URL) throw new Error('run with env -u DATABASE_URL (it may point at the database of another app)');
mkdirSync(OUT, { recursive: true });
writeFileSync(`${OUT}e2e.log`, '');
const t0 = Date.now();
const log = (...a: unknown[]) => {
  const line = `[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
  console.log(line);
  appendFileSync(`${OUT}e2e.log`, line + '\n');
};
const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => {
  checks.push({ name, ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}`, detail ?? '');
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(label: string, fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs: number, everyMs = 500): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${label}`);
    await sleep(everyMs);
  }
}

// ---------- mail stub: records POST /emails and /emails/batch like Resend, 2 requests/s like a Resend team ----------
type Mail = { at: number; key: string; to: string; subject: string; text: string; html: string; headers?: Record<string, string>; attachments?: { filename: string; content: string }[]; reply_to?: string };
const mails: Mail[] = [];
const requestKeys: string[] = [];
const accepted: number[] = [];
let limited = 0;
const stub: Server = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const batch = req.url === '/emails/batch';
    if (req.method !== 'POST' || !(batch || req.url === '/emails')) { res.writeHead(404).end(); return; }
    const t = Date.now();
    if (accepted.filter((x) => t - x < 950).length >= 2) { // 5% slack for timer jitter
      limited++;
      res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': '1' }).end(JSON.stringify({ name: 'rate_limit_exceeded', message: 'Too many requests' }));
      return;
    }
    accepted.push(t);
    const key = String(req.headers['idempotency-key']);
    requestKeys.push(key);
    const ids = (batch ? JSON.parse(body) : [JSON.parse(body)]).map((b: Mail & { to: string[] }) => {
      mails.push({ at: t, key, to: b.to[0]!, subject: b.subject, text: b.text, html: b.html, headers: b.headers, attachments: b.attachments, reply_to: b.reply_to });
      log(`stub <- mail${batch ? ' (batch)' : ''} to=${b.to[0]} subject="${b.subject}"`);
      return { id: `stub_${mails.length}` };
    });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(batch ? { data: ids } : ids[0]));
  });
});

// ---------- the client's own site (other origin): embed + a fake host publisher ----------
let siteHtml = '';
const PUBLISHER = `<!doctype html><meta charset="utf-8"><title>publisher</title>
<script src="https://cdn.jsdelivr.net/npm/livekit-client@2.25.0/dist/livekit-client.umd.js"></script>
<script>
window.publish = async (url, token) => {
  const room = new LivekitClient.Room();
  await room.connect(url, token);
  const tracks = await LivekitClient.createLocalTracks({ audio: true, video: { resolution: { width: 640, height: 360 } } });
  for (const t of tracks) await room.localParticipant.publishTrack(t);
  window.room = room;
  return room.localParticipant.trackPublications.size;
};
</script>`;
const site: Server = createServer((req, res) => {
  const html = req.url === '/publisher.html' ? PUBLISHER : siteHtml;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
});

const listen = (s: Server, port: number) => new Promise<void>((r) => s.listen(port, '127.0.0.1', r));

// ---------- API process ----------
let server: ChildProcess | undefined;
function startApi(webhookSecret: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOST: '127.0.0.1', PORT: '3150', WC_PUBLIC_URL: API,
    RESEND_API_KEY: 're_local_stub', RESEND_API_URL: `http://127.0.0.1:${STUB_PORT}`, MAIL_FROM: 'Webinarclose <noreply@example.com>',
    STRIPE_SECRET_KEY: 'sk_test_e2e_never_called', STRIPE_WEBHOOK_SECRET: webhookSecret,
    STRIPE_PRICE_STARTER: 'price_e2e_starter', STRIPE_PRICE_PRO: 'price_e2e_pro', STRIPE_PRICE_BUSINESS: 'price_e2e_business', STRIPE_PRICE_SCALE: 'price_e2e_scale',
  };
  delete env.DATABASE_URL;
  if (!/^http:\/\/127\.0\.0\.1:/.test(env.RESEND_API_URL!)) throw new Error('mail must go to the local stub');
  const out = createWriteStream(`${OUT}server.log`);
  // --env-file never overrides variables already set, so the values above win over .env.
  server = spawn('node_modules/.bin/tsx', ['--env-file=.env', 'src/server.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout!.pipe(out);
  server.stderr!.pipe(out);
}

const api = async (method: string, path: string, body?: unknown, auth?: string, headers: Record<string, string> = {}) => {
  const res = await fetch(API + path, {
    method, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...headers },
  });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, json, text };
};

async function main() {
  const sql = connect(); // WC_DATABASE_URL, with the DATABASE_URL guard
  await listen(stub, STUB_PORT);
  await listen(site, SITE_PORT);
  const whsec = `whsec_e2e_${randomBytes(16).toString('hex')}`;
  startApi(whsec);
  await until('API health', async () => (await fetch(`${API}/health`).then((r) => r.ok).catch(() => false)), 30_000);
  log('API up with worker loop, mail -> stub');

  // ---------- a. Stripe checkout -> tenant + API key ----------
  const sid = `cs_test_e2e_${randomBytes(12).toString('hex')}`, sfx = randomBytes(6).toString('hex');
  const event = {
    id: `evt_e2e_${sfx}`, type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000),
    data: { object: { id: sid, object: 'checkout.session', mode: 'subscription', payment_status: 'paid', currency: 'eur', amount_subtotal: 500,
      customer: `cus_e2e${sfx}`, subscription: `sub_e2e${sfx}`, metadata: { plan: 'starter' },
      customer_details: { email: 'host@e2e.example', name: 'E2E Host BV' } } },
  };
  const raw = JSON.stringify(event);
  const bad = await api('POST', '/stripe/webhook', raw, undefined, { 'Stripe-Signature': signStripePayload(raw, 'whsec_wrong') });
  check('stripe webhook with a wrong signature is refused', bad.status === 401, bad.status);
  const wh = await api('POST', '/stripe/webhook', raw, undefined, { 'Stripe-Signature': signStripePayload(raw, whsec) });
  check('stripe checkout.session.completed provisions a tenant', wh.status === 200 && wh.json.provisioned === true, wh.json);
  const replay = await api('POST', '/stripe/webhook', raw, undefined, { 'Stripe-Signature': signStripePayload(raw, whsec) });
  check('webhook replay is a no-op', replay.json?.duplicate === true, replay.json);
  const claim = await api('GET', `/billing/claim?session_id=${sid}`);
  const key: string = claim.json?.api_key;
  check('claim returns the live API key once', claim.status === 200 && /^wc_live_/.test(key ?? ''), { status: claim.status, plan: claim.json?.plan });
  check('second claim is refused', (await api('GET', `/billing/claim?session_id=${sid}`)).status === 410);
  const [tenant] = await sql`select id, plan, billing_status, billing_email from tenants where id = ${wh.json.tenant_id}`;
  check('tenant row is active starter with billing email', tenant?.plan === 'starter' && tenant?.billing_status === 'active', tenant);

  // ---------- b. webinars ----------
  const pub: string = (await api('PUT', '/v1/embed', { allowed_origins: [SITE] }, key)).json.publishable_key;
  const startsAt = new Date(Math.ceil((Date.now() + LEAD_MS) / 1000) * 1000);
  const A = (await api('POST', '/v1/webinars', { title: 'E2E: Close more deals', starts_at: startsAt.toISOString(), duration_min: 30, max_viewers: 20 }, key)).json;
  await api('PATCH', `/v1/webinars/${A.id}/page`, {
    subtitle: 'A live end-to-end run', timezone: 'Europe/Amsterdam', description: 'Local proof of the whole flow.',
    hosts: [{ name: 'Test Host', role: 'Founder' }], learn: ['Registration', 'Mails', 'Live player'],
    // slice 5: custom fields, personal thank-you, CTA, share link, own confirmation subject
    fields: [{ key: 'company' }, { key: 'team_size', label: 'Team size', type: 'select', options: ['1-10', '11-50'] }, { key: 'goal', label: 'Your goal', type: 'textarea' }],
    thank_you_title: "You're registered, {first_name|friend}", thank_you_text: 'Bring one deal from {company|your team}.',
    ctas: [{ key: 'book', label: 'Book a call', url: '/demo/cover.jpg' }], share: true,
    mail: { live: { subject: 'Starting now: {webinar_title}, {first_name|see you}' } },
  }, key);
  const later = (ms: number) => new Date(Date.now() + ms).toISOString();
  const B = (await api('POST', '/v1/webinars', { title: 'E2E in 90 minutes', starts_at: later(90 * 60_000), duration_min: 30, max_viewers: 20 }, key)).json;
  const C = (await api('POST', '/v1/webinars', { title: 'E2E in 26 hours', starts_at: later(26 * 3_600_000), duration_min: 30, max_viewers: 20 }, key)).json;
  const D = (await api('POST', '/v1/webinars', { title: 'E2E own mails', starts_at: later(90 * 60_000), duration_min: 30, max_viewers: 20, emails_enabled: false }, key)).json;
  log('webinar A', { id: A.id, slug: A.slug, starts_at: A.starts_at });

  const { chromium } = await import(PLAYWRIGHT);
  const browser = await chromium.launch({
    executablePath: CHROME, headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--allow-loopback-in-peer-connection', '--autoplay-policy=no-user-gesture-required'],
  });
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  // Local-only: LiveKit dev listens on 127.0.0.1, and Chrome offers loopback ICE candidates only to origins
  // with camera/mic permission. Granting it changes nothing on the pages (they never ask for media);
  // real viewers connect over public addresses.
  for (const ctx of [desktop, mobile]) await ctx.grantPermissions(['camera', 'microphone']);
  const shot = (p: any, name: string) => p.screenshot({ path: `${OUT}${name}.png`, fullPage: true });
  const consoleErrors: string[] = [];
  const watch = (p: any, label: string) => p.on('console', (m: any) => { if (m.type() === 'error') consoleErrors.push(`${label}: ${m.text()}`); });

  const hosted = async (ctx: any, email: string, name: string, label: string, query = '', fill?: (p: any) => Promise<void>) => {
    const p = await ctx.newPage(); watch(p, label);
    const res = await p.goto(`${API}/w/${A.slug}${query}`);
    check(`${label}: hosted page loads`, res.status() === 200);
    await shot(p, `${label}-1-registration`);
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    check(`${label}: no horizontal scroll`, !overflow);
    await p.fill('#wc-name', name);
    await p.fill('#wc-email', email);
    if (fill) await fill(p);
    await p.click('button[type=submit]');
    await p.waitForURL(/\/join\?r=[0-9a-f-]{36}&new=1$/, { timeout: 10_000 });
    check(`${label}: lands on its personal page`, (await p.textContent('h1'))?.includes("You're registered") === true);
    await shot(p, `${label}-2-registered`);
    const token = new URL(p.url()).searchParams.get('r')!;
    return { token, p };
  };
  const desk = await hosted(desktop, 'desk@e2e.example', 'Desk Ann', 'desktop');
  await desk.p.close();
  const tDesk = desk.token;
  // Mobile: comes in from a campaign link, fills the custom fields, sees a personal thank-you, clicks the CTA.
  const mob = await hosted(mobile, 'mobile@e2e.example', 'Mobile Bo', 'mobile', '?utm_source=e2e-mobile&utm_campaign=slice5&ref=partner-e2e', async (p) => {
    await shot(p, 'mobile-1b-fields');
    await p.fill('#wc-f-company', 'Bo & Co');
    await p.selectOption('#wc-f-team_size', '11-50');
    await p.fill('#wc-f-goal', 'More demos');
  });
  const tMob = mob.token;
  const thanks = await mob.p.textContent('body');
  check('mobile: personal thank-you title + merge field in text', (await mob.p.textContent('h1')) === "You're registered, Mobile" && thanks!.includes('Bring one deal from Bo & Co.'));
  check('mobile thank-you: no horizontal scroll', !(await mob.p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  const shareUrl = await mob.p.inputValue('#wc-share');
  check('mobile thank-you: share link with personal ref', new RegExp(`/w/${A.slug}\\?ref=[0-9a-f]{10}$`).test(shareUrl), shareUrl);
  await mob.p.click('text=Book a call');
  await mob.p.waitForURL(`${API}/demo/cover.jpg`, { timeout: 10_000 }); // a path CTA lands on the public URL
  check('mobile: CTA goes through /c/ to the configured URL', true);
  await mob.p.close();
  const [mobReg] = await sql`select answers, utm, ref from registrations where email = 'mobile@e2e.example' and webinar_id = ${A.id}`;
  check('mobile registration stored answers + utm + ref', JSON.stringify(mobReg) === JSON.stringify({ answers: { goal: 'More demos', company: 'Bo & Co', team_size: '11-50' }, utm: { source: 'e2e-mobile', campaign: 'slice5' }, ref: 'partner-e2e' }), mobReg);

  // embed.js on another origin
  siteHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Client site</title></head>
<body style="font-family:system-ui;margin:16px"><h1>Client site (other origin)</h1>
<div data-webinarclose-register="${A.id}" data-key="${pub}"></div>
<script src="${API}/embed.js" async></script></body></html>`;
  const ep = await desktop.newPage(); watch(ep, 'embed');
  await ep.goto(SITE);
  await ep.locator('input[name=name]').fill('Embed Cy');
  await ep.locator('input[name=email]').fill('embed@e2e.example');
  await shot(ep, 'embed-1-form');
  await ep.locator('button.b').click();
  await ep.getByText("You're registered").waitFor({ timeout: 10_000 });
  const embedJoin = await ep.locator('a[href*="/join?r="]').getAttribute('href');
  check('embed: registers cross-origin and shows the personal link', /\/join\?r=[0-9a-f-]{36}$/.test(embedJoin ?? ''), embedJoin);
  await shot(ep, 'embed-2-registered');
  await ep.close();
  const tEmbed = new URL(embedJoin!).searchParams.get('r')!;

  // API registrations
  const ra = await api('POST', `/v1/webinars/${A.id}/registrations`, { email: 'api@e2e.example', name: 'Api Dee' }, key);
  check('API registration: 201 with join_url', ra.status === 201 && ra.json.join_url?.includes(ra.json.join_token), ra.status);
  const rq = await api('POST', `/v1/webinars/${A.id}/registrations`, { email: 'quiet@e2e.example', name: 'Quiet Eve', notify: false }, key);
  check('API registration notify:false: 201', rq.status === 201 && rq.json.notify === false);
  await api('POST', `/v1/webinars/${B.id}/registrations`, { email: 'b@e2e.example', name: 'Bea' }, key);
  await api('POST', `/v1/webinars/${C.id}/registrations`, { email: 'c@e2e.example', name: 'Cas' }, key);
  await api('POST', `/v1/webinars/${D.id}/registrations`, { email: 'd@e2e.example', name: 'Dex' }, key);
  const tokens: Record<string, string> = { 'desk@e2e.example': tDesk, 'mobile@e2e.example': tMob, 'embed@e2e.example': tEmbed, 'api@e2e.example': ra.json.join_token };

  // ---------- c. confirmations ----------
  const confirmTo = ['desk@e2e.example', 'mobile@e2e.example', 'embed@e2e.example', 'api@e2e.example', 'b@e2e.example', 'c@e2e.example'];
  const confirmations = () => mails.filter((m) => m.subject.startsWith("You're registered"));
  await until('6 confirmations', () => confirmTo.every((to) => confirmations().some((m) => m.to === to)), 45_000);
  for (const [to, tok] of Object.entries(tokens)) {
    const m = confirmations().find((x) => x.to === to)!;
    const ics = m.attachments?.[0];
    const icsText = ics ? Buffer.from(ics.content, 'base64').toString() : '';
    check(`confirmation ${to}: join link + .ics`, m.text.includes(`${API}/w/${A.slug}/join?r=${tok}`) && m.html.includes(tok)
      && icsText.includes(`DTSTART:${startsAt.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')}`) && m.reply_to === 'host@e2e.example');
  }
  const icsUrl = confirmations().find((m) => m.to === 'desk@e2e.example')!.text.match(/https?:\/\/\S+\.ics/)![0];
  const icsRes = await fetch(icsUrl);
  check('.ics link in the mail downloads a calendar file', icsRes.status === 200 && (icsRes.headers.get('content-type') ?? '').startsWith('text/calendar'));
  check('notify:false and emails_enabled:false registrants got nothing', !mails.some((m) => ['quiet@e2e.example', 'd@e2e.example'].includes(m.to)));

  const outboxOf = async (w: string) => (await sql<{ email: string; kind: string; status: string }[]>`
    select r.email, o.kind, o.status from mail_outbox o join registrations r on r.id = o.registration_id
    where r.webinar_id = ${w} order by r.email, o.send_at, o.kind`).map((r) => `${r.email}:${r.kind}:${r.status}`);
  const kinds = async (w: string) => (await outboxOf(w)).map((s) => s.split(':')[1]);
  check('A (starts in minutes): only confirmation + live queued, 24h/1h not created', JSON.stringify(await kinds(A.id)) === JSON.stringify(['confirmation', 'live', 'confirmation', 'live', 'confirmation', 'live', 'confirmation', 'live']), await outboxOf(A.id));
  check('B (in 90 min): confirmation + 1h + live, no 24h', JSON.stringify(await kinds(B.id)) === JSON.stringify(['confirmation', 'reminder_1h', 'live']), await outboxOf(B.id));
  check('C (in 26 h): confirmation + 24h + 1h + live', JSON.stringify(await kinds(C.id)) === JSON.stringify(['confirmation', 'reminder_24h', 'reminder_1h', 'live']), await outboxOf(C.id));
  check('D (emails off): nothing queued', (await outboxOf(D.id)).length === 0);

  // ---------- e. unsubscribe (api@ registrant) before the start: its live mail must not go ----------
  const unsub = (await sql<{ unsub_token: string }[]>`select unsub_token from registrations where email = 'api@e2e.example' and webinar_id = ${A.id}`)[0]!.unsub_token;
  const up = await desktop.newPage(); watch(up, 'unsub');
  await up.goto(`${API}/u/${unsub}`);
  check('unsubscribe GET shows a button and changes nothing', await up.locator('button[type=submit]').isVisible()
    && (await sql`select unsubscribed_at from registrations where unsub_token = ${unsub}`)[0]!.unsubscribed_at === null);
  await shot(up, 'unsubscribe-1-confirm');
  await up.click('button[type=submit]');
  await up.getByText('Reminders stopped').waitFor({ timeout: 5000 });
  await shot(up, 'unsubscribe-2-done');
  await up.close();
  check('unsubscribe POST sets unsubscribed_at', (await sql`select unsubscribed_at from registrations where unsub_token = ${unsub}`)[0]!.unsubscribed_at !== null);

  // ---------- d1. waiting room via the link from the mail ----------
  const deskJoin = confirmations().find((m) => m.to === 'desk@e2e.example')!.text.match(/https?:\/\/\S+\/join\?r=[0-9a-f-]{36}/)![0];
  const viewer = await desktop.newPage(); watch(viewer, 'viewer');
  await viewer.goto(deskJoin);
  check('join link before start: personal waiting room', (await viewer.textContent('body'))!.includes('Welcome, Desk'));
  await shot(viewer, 'join-1-waiting-desktop');

  // ---------- c2. re-register the same email after the outbox throttle ----------
  const firstDesk = confirmations().find((m) => m.to === 'desk@e2e.example')!;
  const waitMs = firstDesk.at + RESEND_THROTTLE_MS + 5_000 - Date.now();
  if (waitMs > 0) { log(`waiting ${Math.round(waitMs / 1000)}s for the re-send throttle`); await sleep(waitMs); }
  const rp = await desktop.newPage(); watch(rp, 'reregister');
  await rp.goto(`${API}/w/${A.slug}`);
  await rp.fill('#wc-name', 'Someone Else');
  await rp.fill('#wc-email', 'desk@e2e.example');
  await rp.click('button[type=submit]');
  await rp.getByText('Check your inbox').waitFor({ timeout: 10_000 });
  check('re-register same email: "check your inbox", no link on the page', !(await rp.content()).includes(tDesk) && !rp.url().includes(tDesk));
  await shot(rp, 'reregister-check-inbox');
  await rp.close();
  await until('re-sent confirmation', () => confirmations().filter((m) => m.to === 'desk@e2e.example').length === 2, 40_000);
  const two = confirmations().filter((m) => m.to === 'desk@e2e.example');
  check('re-sent confirmation has the same link and a new idempotency key', two[1]!.text.includes(tDesk) && two[0]!.key !== two[1]!.key);
  const pubRepeat = await api('POST', `/public/v1/webinars/${A.id}/registrations`, { name: 'X', email: 'desk@e2e.example' }, pub);
  const pubHoney = await api('POST', `/public/v1/webinars/${A.id}/registrations`, { name: 'X', email: 'z@e2e.example', website: 'x' }, pub);
  check('public API repeat: 202 with the honeypot body, no token', pubRepeat.status === 202 && pubRepeat.text === pubHoney.text && !pubRepeat.text.includes(tDesk), pubRepeat.text);

  // ---------- c3. "live" mail from the running worker at the start time ----------
  log(`waiting for the start at ${startsAt.toISOString()}`);
  const liveTo = ['desk@e2e.example', 'mobile@e2e.example', 'embed@e2e.example'];
  const lives = () => mails.filter((m) => m.subject.startsWith('Starting now'));
  await until('live mails', () => Date.now() > startsAt.getTime() && liveTo.every((to) => lives().some((m) => m.to === to)), LEAD_MS + 60_000, 1000);
  const delays = lives().map((m) => Math.round((m.at - startsAt.getTime()) / 1000));
  check('live mails sent by the worker at the start (0..30 s after)', delays.every((d) => d >= 0 && d <= 30), { delays_s: delays });
  const liveMail = lives().find((m) => m.to === 'desk@e2e.example')!;
  check('live mail uses the tenant subject with merge fields', lives().find((m) => m.to === 'mobile@e2e.example')?.subject === 'Starting now: E2E: Close more deals, Mobile');
  check('live mail has the join link and List-Unsubscribe', liveMail.text.includes(tDesk) && /^<http:\/\/127\.0\.0\.1:3150\/u\/[0-9a-f-]{36}>$/.test(liveMail.headers?.['List-Unsubscribe'] ?? ''));
  check('unsubscribed registrant got no live mail', !lives().some((m) => m.to === 'api@e2e.example'));

  // ---------- d2. host publishes (fake camera + mic), viewer page turns live by itself ----------
  const host = await api('POST', `/v1/webinars/${A.id}/join`, { role: 'host', name: 'Test Host' }, key);
  const pubCtx = await browser.newContext();
  await pubCtx.grantPermissions(['camera', 'microphone']);
  const pp = await pubCtx.newPage(); watch(pp, 'publisher');
  await pp.goto(`${SITE}/publisher.html`);
  await pp.waitForFunction(() => (window as any).LivekitClient, null, { timeout: 20_000 });
  const published = await pp.evaluate(([u, t]: string[]) => (window as any).publish(u, t), [host.json.livekit_url, host.json.token]);
  check('fake host publishes audio + video', published === 2, published);
  await until('webinar live (room_started webhook)', async () => (await api('GET', `/v1/webinars/${A.id}`, undefined, key)).json.status === 'live', 20_000);
  log('webinar status live; waiting for the waiting room to refresh by itself (meta refresh 30 s)');
  await viewer.waitForSelector('#player video', { timeout: 45_000 });
  // Poll with evaluate (CDP), not waitForFunction: the page CSP has no 'unsafe-eval', and we keep CSP on.
  const playing = (p: any) => p.evaluate(() => { const v = document.querySelector('#player video') as HTMLVideoElement | null; return !!v && v.videoWidth > 0 && !v.paused; }).catch(() => false);
  await until('desktop video plays', () => playing(viewer), 30_000);
  const dims = await viewer.evaluate(() => { const v = document.querySelector('#player video') as HTMLVideoElement; return `${v.videoWidth}x${v.videoHeight}`; });
  check('desktop viewer: live player plays the host video', true, dims);
  await sleep(1500);
  await shot(viewer, 'join-2-live-desktop');
  const mviewer = await mobile.newPage(); watch(mviewer, 'mobile-viewer');
  await mviewer.goto(`${API}/w/${A.slug}/join?r=${tMob}`);
  await until('mobile video plays', () => playing(mviewer), 30_000);
  check('mobile viewer (390px): live player plays', !(await mviewer.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)));
  await sleep(1500);
  await shot(mviewer, 'join-2-live-mobile');
  await until('attendance from webhooks', async () => (await api('GET', `/v1/webinars/${A.id}/report`, undefined, key)).json.attended >= 2, 20_000).catch(() => undefined);
  const reportLive = (await api('GET', `/v1/webinars/${A.id}/report`, undefined, key)).json;
  check('report counts the live viewers', reportLive.attended >= 2, { registered: reportLive.registered, attended: reportLive.attended });

  // ---------- funnel (slice 5) ----------
  await until('joined events', async () => (await api('GET', `/v1/webinars/${A.id}/funnel`, undefined, key)).json.steps[2].count >= 2, 20_000).catch(() => undefined);
  const funnel = (await api('GET', `/v1/webinars/${A.id}/funnel`, undefined, key)).json;
  const step = (s: string) => funnel.steps.find((x: any) => x.step === s).count;
  log('funnel', funnel.steps);
  check('funnel: views >= 4, registered 5, joined >= 2, cta_click 1', step('page_view') >= 4 && step('registered') === 5 && step('joined') >= 2 && step('cta_click') === 1, funnel.steps);
  const mobSource = funnel.by_utm_source.find((r: any) => r.utm_source === 'e2e-mobile');
  check('funnel by utm_source: e2e-mobile 1 view, 1 registered, 1 joined, 1 click', mobSource?.page_view === 1 && mobSource.registered === 1 && mobSource.joined === 1 && mobSource.cta_click === 1, mobSource);
  check('funnel by ref: partner-e2e registered 1', funnel.by_ref.find((r: any) => r.ref === 'partner-e2e')?.registered === 1);
  const mobId = (await sql`select id from registrations where email = 'mobile@e2e.example' and webinar_id = ${A.id}`)[0]!.id;
  const tl = (await api('GET', `/v1/registrations/${mobId}/timeline`, undefined, key)).json;
  check('timeline mobile: registered -> cta_click -> joined', JSON.stringify(tl.events.map((e: any) => e.type).filter((x: string) => x !== 'left')) === JSON.stringify(['registered', 'cta_click', 'joined']), tl.events.map((e: any) => e.type));
  writeFileSync(`${OUT}funnel.json`, JSON.stringify({ funnel, timeline_mobile: tl }, null, 2));

  // ---------- d3. end ----------
  const ended = await api('POST', `/v1/webinars/${A.id}/end`, undefined, key);
  check('end webinar via API', ended.status === 200 && ended.json.status === 'ended');
  await viewer.getByText('This webinar has ended').waitFor({ timeout: 30_000 });
  check('viewer page moves to "ended" by itself', true);
  await shot(viewer, 'join-3-ended-desktop');
  await mviewer.getByText('This webinar has ended').waitFor({ timeout: 30_000 });
  await shot(mviewer, 'join-3-ended-mobile');

  // ---------- duplicates ----------
  await sleep(20_000); // one more worker tick: nothing else may go out
  const count = new Map<string, number>();
  for (const m of mails) count.set(`${m.to}|${m.subject}`, (count.get(`${m.to}|${m.subject}`) ?? 0) + 1);
  const dupes = [...count].filter(([k, n]) => n > (k.startsWith('desk@') && k.includes("You're registered") ? 2 : 1));
  check('no duplicate mails (only the asked-for re-send)', dupes.length === 0, dupes);
  check('idempotency keys unique per request', new Set(requestKeys).size === requestKeys.length);
  check('mail paced under the 2 requests/s limit (no 429 from the stub)', limited === 0);
  check('no failed outbox rows', (await sql`select count(*)::int as n from mail_outbox where tenant_id = ${tenant!.id} and status = 'failed'`)[0]!.n === 0);
  log('outbox A', await outboxOf(A.id));
  log('mails', mails.map((m) => `${m.to} | ${m.subject} | +${((m.at - t0) / 1000).toFixed(0)}s`));
  log('browser console errors', consoleErrors);
  writeFileSync(`${OUT}mails.json`, JSON.stringify(mails.map(({ html, ...m }) => m), null, 2));
  await browser.close();
  await sql.end();
}

let failed = false;
try {
  await main();
} catch (e) {
  failed = true;
  log('ERROR', String((e as Error).stack ?? e));
} finally {
  server?.kill('SIGTERM');
  stub.close(); site.close();
  const bad = checks.filter((c) => !c.ok);
  log(`SUMMARY ${checks.length - bad.length}/${checks.length} checks passed${failed ? ', run aborted' : ''}; artifacts in ${OUT}`);
  writeFileSync(`${OUT}checks.json`, JSON.stringify(checks, null, 2));
  process.exit(failed || bad.length ? 1 : 0);
}
