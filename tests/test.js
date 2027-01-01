// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end tests: a real server process, a fake SMTP relay, and the official Resend client. No internet needed.
'use strict';
const { spawn } = require('node:child_process'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http'), crypto = require('node:crypto');
const { SMTPServer } = require('smtp-server'), { simpleParser } = require('mailparser'), nodemailer = require('nodemailer');
const KEY = 'k'.repeat(40), API = 'http://127.0.0.1:3925', dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poste-'));
process.env.RESEND_BASE_URL = API;
const { Resend } = require('resend');
let ok = 0, ko = 0; const mails = [], hooks = []; let busyOnce = true;
const check = (name, test, more) => { test ? ok++ : (ko++, console.log('FAILED', name, more ?? '')); };
const wait = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end;) { const r = await fn(); if (r) return r; await new Promise(r => setTimeout(r, 100)); } };
const api = async (method, url, body, headers = {}) => {
  const r = await fetch(API + url, { method, headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
  return { code: r.status, body: await r.json().catch(() => null) };
};
const relay = new SMTPServer({ authOptional: true, disabledCommands: ['STARTTLS', 'AUTH'],
  onRcptTo(a, s, done) {
    if (a.address.startsWith('unknown@')) return done(Object.assign(new Error('No such user'), { responseCode: 550 }));
    if (a.address.startsWith('busy@') && busyOnce) { busyOnce = false; return done(Object.assign(new Error('Try later'), { responseCode: 451 })); }
    done();
  },
  onData(s, session, done) { simpleParser(s).then(m => { mails.push({ ...m, rcpt: session.envelope.rcptTo.map(r => r.address) }); done(); }, done); } });
const hook = http.createServer((q, s) => { let t = ''; q.on('data', d => t += d).on('end', () => { hooks.push({ text: t, signature: q.headers['x-poste-signature'] }); s.end(); }); });

(async () => {
  await new Promise(r => relay.listen(2925, '127.0.0.1', r)); await new Promise(r => hook.listen(3926, '127.0.0.1', r));
  const env = { PATH: process.env.PATH, PORT: 3925, POSTE_DB: dir + '/t.db', POSTE_KEYS: KEY, PUBLIC_URL: API, RELAY_HOST: '127.0.0.1', RELAY_PORT: 2925, RELAY_TLS: 'off', RATE_PER_SEC: 50, RETRY_MS: 200,
    INBOUND_PORT: 2926, INBOUND_DOMAINS: 'in.test', FORWARD_TO: 'me@home.test', FORWARD_FROM: 'Poste <poste@in.test>', INBOUND_WEBHOOK: 'http://127.0.0.1:3926/' };
  const server = spawn('node', [path.join(__dirname, '../server.js')], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  try {
    check('starts', await wait(() => fetch(API + '/health').then(r => r.ok, () => false)));
    check('wrong key', (await api('GET', '/emails', null, { Authorization: 'Bearer nope' })).code === 401);
    check('missing fields', (await api('POST', '/emails', { from: 'a@b.test' })).code === 422);

    const resend = new Resend(KEY);
    const sent = await resend.emails.send({ from: 'Shop <shop@b.test>', to: ['ana@c.test'], cc: 'cc@c.test', replyTo: 'help@b.test', subject: 'Commande n° 7 prête', html: '<p>Été</p>', attachments: [{ filename: 'f.txt', content: Buffer.from('hello') }] });
    check('resend client: accepted', sent.data?.id, sent.error);
    const m = await wait(() => mails.find(x => x.subject === 'Commande n° 7 prête'));
    check('mail arrives', m && m.html.includes('Été') && m.from.value[0].address === 'shop@b.test' && m.replyTo.value[0].address === 'help@b.test' && m.rcpt.length === 2);
    check('attachment arrives', m?.attachments[0]?.content.toString() === 'hello');
    check('resend client: status', (await wait(async () => { const r = await resend.emails.get(sent.data.id); return r.data?.last_event === 'sent' && r; })));
    const batch = await resend.batch.send([1, 2].map(n => ({ from: 'a@b.test', to: 'b@c.test', subject: 'lot ' + n, text: 'x' })));
    check('resend client: batch', batch.data?.data?.length === 2 && await wait(() => mails.filter(x => x.subject.startsWith('lot')).length === 2), batch.error);

    for (const a of [{ filename: 'x', path: '/etc/passwd' }, { filename: 'x', path: 'http://127.0.0.1:3926/' }, { filename: 'x' }])
      check('attachment by path refused', (await api('POST', '/emails', { from: 'a@b.test', to: 'b@c.test', subject: 'leak', text: 'x', attachments: [a] })).code === 422);
    const twice = { from: 'a@b.test', to: 'b@c.test', subject: 'once', text: 'x' };
    const [a, b] = [await api('POST', '/emails', twice, { 'Idempotency-Key': 'k1' }), await api('POST', '/emails', twice, { 'Idempotency-Key': 'k1' })];
    check('idempotency', a.body.id === b.body.id);
    const later = await api('POST', '/emails', { ...twice, subject: 'later', scheduled_at: new Date(Date.now() + 3600e3) });
    check('cancel', (await api('POST', `/emails/${later.body.id}/cancel`)).code === 200 && (await api('POST', `/emails/${later.body.id}/cancel`)).code === 422);
    const before = (await api('GET', '/stats')).body.emails.queued || 0;
    check('a batch is all or nothing', (await api('POST', '/emails/batch', [{ ...twice, subject: 'half', scheduled_at: new Date(Date.now() + 3600e3) }, { to: 'x' }])).code === 422 && ((await api('GET', '/stats')).body.emails.queued || 0) === before);
    check('bad date', (await api('POST', '/emails', { ...twice, scheduled_at: 'tomorrowish' })).code === 422);
    const inj = await api('POST', '/emails', { ...twice, subject: 'inj\r\nBcc: spy@x.test' });
    const im = await wait(() => mails.find(x => x.subject?.startsWith('inj')));
    check('no header injection', inj.code === 200 && im && !im.bcc && im.rcpt.length === 1);

    const gone = await api('POST', '/emails', { ...twice, to: 'unknown@c.test', subject: 'gone' });
    check('bounce', await wait(async () => (await api('GET', '/emails/' + gone.body.id)).body.last_event === 'bounced'));
    check('bounce is suppressed', (await api('GET', '/suppressions')).body.data.some(s => s.email === 'unknown@c.test'));
    const again = await api('POST', '/emails', { ...twice, to: 'unknown@c.test', subject: 'again' });
    check('suppressed is not sent', await wait(async () => (await api('GET', '/emails/' + again.body.id)).body.last_event === 'suppressed'));
    await api('POST', '/emails', { ...twice, to: 'busy@c.test', subject: 'retry me' });
    check('temporary refusal is retried', await wait(() => mails.find(x => x.subject === 'retry me')));
    check('sent once', mails.filter(x => x.subject === 'once').length === 1 && !mails.some(x => ['later', 'leak'].includes(x.subject)));

    const seg = (await api('POST', '/segments', { name: 'news' })).body.id;
    await api('POST', '/contacts/import', [{ email: 'Lea@c.test', first_name: 'Léa <b>', segments: [seg] }, { email: 'tom@c.test', segments: [seg] }, { email: 'no@c.test', unsubscribed: true, segments: [seg] }]);
    const bc = await api('POST', '/broadcasts', { segment_id: seg, from: 'n@b.test', subject: 'Bonjour {{{FIRST_NAME}}}', html: '<p>Salut {{first_name}}</p>' });
    check('broadcast skips unsubscribed', bc.body.recipients === 2);
    const lea = await wait(() => mails.find(x => x.subject === 'Bonjour Léa <b>'));
    check('broadcast is personal and escaped', lea?.html.includes('Salut Léa &lt;b&gt;'));
    const link = lea?.html.match(/href="([^"]+unsubscribe[^"]+)"/)?.[1];
    check('one-click header', JSON.stringify(lea?.headers.get('list') || '').includes('unsubscribe'));
    const state = async () => (await api('GET', '/contacts')).body.data.find(c => c.email === 'Lea@c.test').unsubscribed;
    check('opening the link changes nothing', (await fetch(link)).ok && !(await state()));
    check('forged link', (await fetch(link.slice(0, -4) + '0000', { method: 'POST' })).status === 400);
    check('unsubscribe', (await fetch(link, { method: 'POST' })).ok && await state());
    check('next broadcast', (await api('POST', '/broadcasts', { segment_id: seg, from: 'n@b.test', subject: 'x', html: 'x' })).body.recipients === 1);

    const mx = nodemailer.createTransport({ host: '127.0.0.1', port: 2926, tls: { rejectUnauthorized: false } });
    check('open relay refused', await mx.sendMail({ from: 'x@y.test', to: 'z@elsewhere.test', subject: 's', text: 't' }).then(() => false, e => e.responseCode === 550));
    await mx.sendMail({ from: 'x@y.test', to: 'contact@in.test', subject: 'Question', text: '<script>1</script>', attachments: [{ filename: 'p.txt', content: 'pj' }] });
    const got = (await api('GET', '/received')).body.data[0], full = (await api('GET', '/received/' + got?.id)).body;
    check('received', got?.subject === 'Question' && full.attachments[0].content === Buffer.from('pj').toString('base64'));
    const fw = await wait(() => mails.find(x => x.subject === '[contact@in.test] Question'));
    check('forwarded, escaped', fw && !fw.html.includes('<script>') && fw.attachments.length === 1);
    const h = await wait(() => hooks[0]);
    check('webhook signed', h && h.signature === crypto.createHmac('sha256', KEY).update(h.text).digest('hex'));
    mx.close();
  } catch (e) { ko++; console.log('FAILED', e); }
  server.kill(); relay.close(); hook.close(); fs.rmSync(dir, { recursive: true, force: true });
  console.log(`OK ${ok} FAILED ${ko}`); process.exit(ko ? 1 : 0);
})();
