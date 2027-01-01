// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026-2027 NELVIS ASSURANCES ET CRÉDIT
// NELVIS POSTE: a small e-mail sending service with the same API as Resend.
'use strict';
const crypto = require('node:crypto');
const express = require('express');
const nodemailer = require('nodemailer');
const { DatabaseSync } = require('node:sqlite');

const E = process.env;
const list = v => (v || '').split(',').map(s => s.trim()).filter(Boolean);
const C = {
  port: +(E.PORT || 3025),
  host: E.HOST || '127.0.0.1',
  db: E.POSTE_DB || './poste.db',
  keys: list(E.POSTE_KEYS),
  url: (E.PUBLIC_URL || 'http://localhost:3025').replace(/\/$/, ''),
  perSecond: +(E.RATE_PER_SEC || 5),
  maxAttempts: 6,
  retryMs: +(E.RETRY_MS || 60000),
  inbound: { port: +(E.INBOUND_PORT || 0), domains: list(E.INBOUND_DOMAINS).map(d => d.toLowerCase()),
    forwardTo: E.FORWARD_TO, forwardFrom: E.FORWARD_FROM, webhook: E.INBOUND_WEBHOOK },
};
if (!C.keys.length || C.keys.some(k => k.length < 32)) { console.error('POSTE_KEYS: one key or more, 32 characters or more each'); process.exit(1); }
if (!E.RELAY_HOST) { console.error('RELAY_HOST is missing (Amazon SES, Postfix, or any SMTP server)'); process.exit(1); }

// ---------- Database ----------
const db = new DatabaseSync(C.db);
db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000');
db.exec(`
CREATE TABLE IF NOT EXISTS emails(
  id TEXT PRIMARY KEY, idem TEXT UNIQUE, broadcast_id TEXT, sender TEXT, recipients TEXT, cc TEXT, bcc TEXT, reply_to TEXT,
  subject TEXT, html TEXT, text TEXT, headers TEXT, tags TEXT, attachments TEXT,
  status TEXT DEFAULT 'queued', attempts INT DEFAULT 0, last_error TEXT, message_id TEXT, created_at TEXT, scheduled_at TEXT, sent_at TEXT);
CREATE INDEX IF NOT EXISTS emails_queue ON emails(status, scheduled_at);
CREATE TABLE IF NOT EXISTS contacts(id TEXT PRIMARY KEY, email TEXT UNIQUE COLLATE NOCASE, first_name TEXT, last_name TEXT, unsubscribed INT DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS segments(id TEXT PRIMARY KEY, name TEXT UNIQUE, created_at TEXT);
CREATE TABLE IF NOT EXISTS contact_segments(contact_id TEXT, segment_id TEXT, PRIMARY KEY(contact_id, segment_id));
CREATE TABLE IF NOT EXISTS suppressions(email TEXT PRIMARY KEY COLLATE NOCASE, reason TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS broadcasts(id TEXT PRIMARY KEY, segment_id TEXT, subject TEXT, total INT, created_at TEXT);
CREATE TABLE IF NOT EXISTS received(id TEXT PRIMARY KEY, sender TEXT, recipients TEXT, subject TEXT, text TEXT, html TEXT, attachments TEXT, created_at TEXT);
`);
/** All or nothing: if one line fails, none is kept */
const together = fn => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const arr = v => v == null ? [] : Array.isArray(v) ? v : [v];
const bare = a => (String(a).match(/<([^>]+)>/) || [, String(a)])[1].trim().toLowerCase();
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const sign = text => crypto.createHmac('sha256', C.keys[0]).update(text).digest('hex');
const unsubToken = email => sign('unsubscribe:' + bare(email)).slice(0, 32);
const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
const invalid = (message, http = 422) => Object.assign(new Error(message), { http });
const suppressed = email => db.prepare('SELECT 1 FROM suppressions WHERE email=?').get(bare(email));

// ---------- Sending ----------
const relay = nodemailer.createTransport({
  host: E.RELAY_HOST, port: +(E.RELAY_PORT || 587), secure: +E.RELAY_PORT === 465, requireTLS: E.RELAY_TLS !== 'off', ignoreTLS: E.RELAY_TLS === 'off',
  auth: E.RELAY_USER ? { user: E.RELAY_USER, pass: E.RELAY_PASS } : undefined, pool: true, maxConnections: 3,
});
let busy = false;
async function worker() {
  if (busy) return;
  busy = true;
  try {
    const batch = db.prepare(`SELECT * FROM emails WHERE status IN ('queued','retry') AND scheduled_at <= ? ORDER BY created_at LIMIT ?`).all(now(), C.perSecond);
    for (const e of batch) {
      const keep = column => JSON.parse(e[column]).filter(r => !suppressed(r));
      const to = keep('recipients');
      if (!to.length) { db.prepare(`UPDATE emails SET status='suppressed' WHERE id=?`).run(e.id); continue; }
      try {
        const info = await relay.sendMail({
          from: e.sender, to, cc: keep('cc'), bcc: keep('bcc'), replyTo: JSON.parse(e.reply_to), subject: e.subject,
          html: e.html || undefined, text: e.text || undefined, headers: JSON.parse(e.headers),
          attachments: JSON.parse(e.attachments).map(a => ({ filename: a.filename, contentType: a.content_type, cid: a.content_id, content: Buffer.from(a.content, 'base64') })),
          disableFileAccess: true, disableUrlAccess: true,
        });
        db.prepare(`UPDATE emails SET status='sent', sent_at=?, message_id=?, attempts=attempts+1, last_error=NULL WHERE id=?`).run(now(), info.messageId, e.id);
      } catch (err) {
        const attempts = e.attempts + 1, refused = err.responseCode >= 500 && err.command === 'RCPT TO', permanent = err.responseCode >= 500 && err.code !== 'EAUTH';
        if (permanent || attempts >= C.maxAttempts) {
          db.prepare('UPDATE emails SET status=?, attempts=?, last_error=? WHERE id=?').run(refused ? 'bounced' : 'failed', attempts, String(err.message).slice(0, 500), e.id);
          if (refused && to.length === 1) db.prepare('INSERT OR IGNORE INTO suppressions VALUES(?,?,?)').run(bare(to[0]), 'bounce', now());
        } else {
          db.prepare(`UPDATE emails SET status='retry', attempts=?, last_error=?, scheduled_at=? WHERE id=?`)
            .run(attempts, String(err.message).slice(0, 500), new Date(Date.now() + C.retryMs * 2 ** attempts).toISOString(), e.id);
        }
      }
    }
  } catch (err) { console.error('worker', err); } finally { busy = false; }
}
setInterval(worker, 1000);

// ---------- API, same routes as Resend ----------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '30mb' }));
app.use(express.urlencoded({ extended: false, limit: '10kb' }));
const fail = (res, code, message, name = 'validation_error') => res.status(code).json({ statusCode: code, name, message });
const auth = (req, res, next) => {
  const key = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  C.keys.some(k => same(k, key)) ? next() : fail(res, 401, 'API key is invalid', 'invalid_api_key');
};
const date = v => { const d = new Date(v); if (isNaN(d)) throw invalid('scheduled_at must be an ISO 8601 date'); return d.toISOString(); };

function queueEmail(b, idem, broadcastId) {
  if (!b || !b.from || !arr(b.to).length || !b.subject || !(b.html || b.text)) throw invalid('from, to, subject and html (or text) are required');
  if (arr(b.to).length + arr(b.cc).length + arr(b.bcc).length > 50) throw invalid('50 recipients at most per e-mail');
  const attachments = arr(b.attachments).map(a => {
    if (!a || a.path || a.content == null) throw invalid('attachments: send the file in "content" (base64). "path" is refused, because it would make this server read files or addresses for the caller');
    return { filename: a.filename, content_type: a.content_type, content_id: a.content_id, content: Buffer.from(a.content.data || a.content, 'base64').toString('base64') };
  });
  const headers = b.headers || {};
  if (idem) { const known = db.prepare('SELECT id FROM emails WHERE idem=?').get(idem); if (known) return known.id; }
  const id = uid();
  db.prepare(`INSERT INTO emails(id,idem,broadcast_id,sender,recipients,cc,bcc,reply_to,subject,html,text,headers,tags,attachments,created_at,scheduled_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, idem || null, broadcastId || null, b.from, ...[b.to, b.cc, b.bcc, b.reply_to].map(v => JSON.stringify(arr(v))),
    b.subject, b.html || null, b.text || null, JSON.stringify(headers), JSON.stringify(arr(b.tags)), JSON.stringify(attachments), now(), b.scheduled_at ? date(b.scheduled_at) : now());
  return id;
}
const show = e => ({ object: 'email', id: e.id, from: e.sender, to: JSON.parse(e.recipients), cc: JSON.parse(e.cc), bcc: JSON.parse(e.bcc), reply_to: JSON.parse(e.reply_to),
  subject: e.subject, html: e.html, text: e.text, created_at: e.created_at, scheduled_at: e.scheduled_at, sent_at: e.sent_at,
  last_event: e.status === 'retry' ? 'queued' : e.status, attempts: e.attempts, error: e.last_error });
const limit = req => Math.min(Math.max(+req.query.limit || 20, 1), 100);

app.post('/emails', auth, (req, res) => res.json({ id: queueEmail(req.body, req.get('idempotency-key')) }));
app.post('/emails/batch', auth, (req, res) => {
  if (!Array.isArray(req.body) || req.body.length > 100) throw invalid('send a list of 100 e-mails at most');
  res.json({ data: together(() => req.body.map(b => ({ id: queueEmail(b) }))) });
});
app.get('/emails', auth, (req, res) => res.json({ object: 'list', data: db.prepare('SELECT * FROM emails ORDER BY created_at DESC LIMIT ?').all(limit(req)).map(show) }));
app.get('/emails/:id', auth, (req, res) => { const e = db.prepare('SELECT * FROM emails WHERE id=?').get(req.params.id); e ? res.json(show(e)) : fail(res, 404, 'Email not found', 'not_found'); });
app.post('/emails/:id/cancel', auth, (req, res) => {
  if (!db.prepare(`UPDATE emails SET status='canceled' WHERE id=? AND status IN ('queued','retry')`).run(req.params.id).changes) throw invalid('already sent, or not found');
  res.json({ object: 'email', id: req.params.id });
});

// ---------- Contacts, segments, broadcasts ----------
function saveContact(b) {
  if (!b || !b.email) throw invalid('email is required');
  let id = db.prepare('SELECT id FROM contacts WHERE email=?').get(b.email)?.id;
  const flag = b.unsubscribed == null ? null : +!!b.unsubscribed;
  if (id) db.prepare('UPDATE contacts SET first_name=COALESCE(?,first_name), last_name=COALESCE(?,last_name), unsubscribed=COALESCE(?,unsubscribed) WHERE id=?').run(b.first_name ?? null, b.last_name ?? null, flag, id);
  else db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?)').run(id = uid(), b.email, b.first_name || null, b.last_name || null, flag || 0, now());
  for (const s of arr(b.segments)) db.prepare('INSERT OR IGNORE INTO contact_segments VALUES(?,?)').run(id, s.id || s);
  return id;
}
app.post('/contacts', auth, (req, res) => res.json({ object: 'contact', id: saveContact(req.body) }));
app.post('/contacts/import', auth, (req, res) => res.json({ object: 'import', count: together(() => arr(req.body).map(saveContact)).length }));
app.get('/contacts', auth, (req, res) => {
  const rows = req.query.segment_id ? db.prepare('SELECT c.* FROM contacts c JOIN contact_segments s ON s.contact_id=c.id WHERE s.segment_id=?').all(req.query.segment_id)
    : db.prepare('SELECT * FROM contacts ORDER BY created_at DESC').all();
  res.json({ object: 'list', data: rows.map(c => ({ ...c, unsubscribed: !!c.unsubscribed })) });
});
app.delete('/contacts/:key', auth, (req, res) => {
  const c = db.prepare('SELECT id FROM contacts WHERE id=? OR email=?').get(req.params.key, req.params.key);
  if (!c) return fail(res, 404, 'Contact not found', 'not_found');
  db.prepare('DELETE FROM contact_segments WHERE contact_id=?').run(c.id);
  db.prepare('DELETE FROM contacts WHERE id=?').run(c.id);
  res.json({ object: 'contact', id: c.id, deleted: true });
});
app.post('/segments', auth, (req, res) => {
  if (!req.body?.name) throw invalid('name is required');
  db.prepare('INSERT OR IGNORE INTO segments VALUES(?,?,?)').run(uid(), req.body.name, now());
  res.json({ object: 'segment', ...db.prepare('SELECT id, name FROM segments WHERE name=?').get(req.body.name) });
});
app.get('/segments', auth, (req, res) => res.json({ object: 'list', data: db.prepare('SELECT s.*, (SELECT COUNT(*) FROM contact_segments c WHERE c.segment_id=s.id) contacts FROM segments s').all() }));

app.post('/broadcasts', auth, (req, res) => {
  const b = req.body || {};
  if (!b.segment_id || !b.from || !b.subject || !b.html) throw invalid('segment_id, from, subject and html are required');
  const contacts = db.prepare(`SELECT c.* FROM contacts c JOIN contact_segments s ON s.contact_id=c.id WHERE s.segment_id=? AND c.unsubscribed=0 AND c.email NOT IN (SELECT email FROM suppressions)`).all(b.segment_id);
  const id = uid();
  together(() => {
    db.prepare('INSERT INTO broadcasts VALUES(?,?,?,?,?)').run(id, b.segment_id, b.subject, contacts.length, now());
    for (const c of contacts) {
      const link = `${C.url}/unsubscribe/${encodeURIComponent(c.email)}/${unsubToken(c.email)}`;
      const fill = (s, f) => s && s.replace(/\{\{\{?\s*(?:contact\.)?(first_name|last_name|RESEND_UNSUBSCRIBE_URL|UNSUBSCRIBE_URL)\s*\}?\}\}/gi, (_, k) => /URL$/i.test(k) ? link : f(c[k.toLowerCase()] || ''));
      let html = fill(b.html, esc);
      if (!html.includes(link)) html += `<p style="font-size:12px;color:#666;margin-top:24px"><a href="${link}">${esc(b.unsubscribe_text || 'Unsubscribe')}</a></p>`;
      queueEmail({ from: b.from, to: c.email, reply_to: b.reply_to, subject: fill(b.subject, String), html, text: fill(b.text, String), scheduled_at: b.scheduled_at,
        headers: { 'List-Unsubscribe': `<${link}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }, null, id);
    }
  });
  res.json({ object: 'broadcast', id, recipients: contacts.length });
});
app.get('/broadcasts/:id', auth, (req, res) => {
  const b = db.prepare('SELECT * FROM broadcasts WHERE id=?').get(req.params.id);
  if (!b) return fail(res, 404, 'Broadcast not found', 'not_found');
  res.json({ object: 'broadcast', ...b, stats: Object.fromEntries(db.prepare('SELECT status, COUNT(*) n FROM emails WHERE broadcast_id=? GROUP BY status').all(b.id).map(r => [r.status, r.n])) });
});

app.get('/suppressions', auth, (req, res) => res.json({ object: 'list', data: db.prepare('SELECT * FROM suppressions').all() }));
app.post('/suppressions', auth, (req, res) => { if (!req.body?.email) throw invalid('email is required'); db.prepare('INSERT OR REPLACE INTO suppressions VALUES(?,?,?)').run(bare(req.body.email), req.body.reason || 'manual', now()); res.json({ ok: true }); });
app.delete('/suppressions/:email', auth, (req, res) => { db.prepare('DELETE FROM suppressions WHERE email=?').run(bare(req.params.email)); res.json({ ok: true }); });

// Opening the link only shows a button: mail scanners open links, and must not unsubscribe people.
const page = body => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Unsubscribe</title><body style="font:16px system-ui;padding:40px;text-align:center">${body}`;
app.all('/unsubscribe/:email/:token', (req, res) => {
  if (!same(unsubToken(req.params.email), req.params.token)) return res.status(400).send(page('<p>Invalid link. Lien invalide.</p>'));
  if (req.method !== 'POST') return res.send(page(`<p>${esc(req.params.email)}</p><form method="post"><button style="font:inherit;padding:10px 18px">Unsubscribe / Se désabonner</button></form>`));
  db.prepare('UPDATE contacts SET unsubscribed=1 WHERE email=?').run(req.params.email);
  db.prepare('INSERT OR REPLACE INTO suppressions VALUES(?,?,?)').run(bare(req.params.email), 'unsubscribed', now());
  res.send(page('<p>Done. You will not receive these e-mails again.<br>C’est fait. Vous ne recevrez plus ces e-mails.</p>'));
});

app.get('/stats', auth, (req, res) => res.json({
  emails: Object.fromEntries(db.prepare('SELECT status, COUNT(*) n FROM emails GROUP BY status').all().map(r => [r.status, r.n])),
  ...Object.fromEntries(['contacts', 'segments', 'suppressions', 'received'].map(t => [t, db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n])),
}));
app.get('/health', (req, res) => res.json({ ok: true }));
app.get('/received', auth, (req, res) => res.json({ object: 'list', data: db.prepare('SELECT id, sender, recipients, subject, created_at FROM received ORDER BY created_at DESC LIMIT ?').all(limit(req)).map(r => ({ ...r, recipients: JSON.parse(r.recipients) })) }));
app.get('/received/:id', auth, (req, res) => { const r = db.prepare('SELECT * FROM received WHERE id=?').get(req.params.id); r ? res.json({ ...r, recipients: JSON.parse(r.recipients), attachments: JSON.parse(r.attachments) }) : fail(res, 404, 'Not found', 'not_found'); });
app.use((err, req, res, next) => { const code = err.http || err.status || 500; if (code >= 500) console.error(err); fail(res, code, code >= 500 ? 'Internal error' : err.message, code >= 500 ? 'application_error' : 'validation_error'); });

// ---------- Receiving (optional) ----------
const IN = C.inbound;
if (IN.port && IN.domains.length) {
  const { SMTPServer } = require('smtp-server'), { simpleParser } = require('mailparser'), fs = require('node:fs');
  new SMTPServer({
    ...(E.TLS_CERT ? { key: fs.readFileSync(E.TLS_KEY), cert: fs.readFileSync(E.TLS_CERT) } : {}),
    banner: 'NELVIS POSTE', authOptional: true, disabledCommands: ['AUTH'], size: 25 * 1024 * 1024,
    onRcptTo(a, s, done) { done(IN.domains.includes(a.address.toLowerCase().split('@')[1]) ? null : Object.assign(new Error('Relay refused'), { responseCode: 550 })); },
    onData(stream, session, done) {
      simpleParser(stream).then(m => {
        if (stream.sizeExceeded) throw Object.assign(new Error('Message too big'), { responseCode: 552 });
        const id = uid(), to = session.envelope.rcptTo.map(r => r.address), from = m.from?.text || session.envelope.mailFrom.address || '';
        const files = m.attachments.map(a => ({ filename: a.filename, content_type: a.contentType, content: a.content.toString('base64') }));
        db.prepare('INSERT INTO received VALUES(?,?,?,?,?,?,?,?)').run(id, from, JSON.stringify(to), m.subject || '', m.text || '', m.html || '', JSON.stringify(files), now());
        if (IN.forwardTo && IN.forwardFrom) queueEmail({ from: IN.forwardFrom, to: IN.forwardTo, reply_to: m.from?.value[0]?.address, subject: `[${to.join(', ')}] ${m.subject || ''}`,
          html: `<p style="color:#666;font-size:12px">To ${esc(to.join(', '))}, from ${esc(from)}</p>` + (m.html || `<pre>${esc(m.text)}</pre>`), attachments: files });
        if (IN.webhook) {
          const body = JSON.stringify({ type: 'email.received', created_at: now(), data: { id, from, to, subject: m.subject, text: m.text, html: m.html || null } });
          fetch(IN.webhook, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Poste-Signature': sign(body) }, body, signal: AbortSignal.timeout(10000) }).catch(e => console.error('webhook', e.message));
        }
        done();
      }).catch(done);
    },
  }).on('error', e => console.error('inbound', e.message)).listen(IN.port, () => console.log(`Receiving on port ${IN.port} for ${IN.domains.join(', ')}`));
}

app.listen(C.port, C.host, () => console.log(`NELVIS POSTE on ${C.host}:${C.port}`));
