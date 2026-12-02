/**
 * Practical Science Learning — Razorpay gateway, single file, zero dependencies.
 *
 * Deploy: put this file in a GitHub repo, create a Render "Web Service" from it
 * with start command `node server.js`, and set these environment variables:
 *
 *   RAZORPAY_KEY_ID          rzp_test_... (or rzp_live_...)
 *   RAZORPAY_KEY_SECRET      from the Razorpay dashboard
 *   RAZORPAY_WEBHOOK_SECRET  any long random string (same one in the dashboard)
 *   ADMIN_TOKEN              any long random string
 *   DATA_FILE                optional, defaults to ./data.json
 *
 * Runs on Node 18+ (needs global fetch).
 */
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/* ------------------------------------------------------------------ config */

const ENV = process.env;
const KEY_ID = ENV.RAZORPAY_KEY_ID || '';
const KEY_SECRET = ENV.RAZORPAY_KEY_SECRET || '';
const WEBHOOK_SECRET = ENV.RAZORPAY_WEBHOOK_SECRET || '';
const ADMIN_TOKEN = ENV.ADMIN_TOKEN || '';
const DATA_FILE = ENV.DATA_FILE || path.join(__dirname, 'data.json');
const PORT = Number(ENV.PORT || 3000);
const BRAND = ENV.BRAND_NAME || 'Practical Science Learning';
const CURRENCY = ENV.CURRENCY || 'INR';
const BUILD = 'single v1.0 · 2026-12-02';

// One product: ₹99 buys 30 days. Edit here if the price changes.
const PRODUCTS = {
  psl_month: {
    id: 'psl_month',
    label: 'Premium — 1 month',
    description: 'One payment, 30 days of premium.',
    amount: 9900,
    period: 'monthly',
    interval: 1,
  },
};

/* ------------------------------------------------------------------- store */

let db = { orders: {}, payments: {}, entitlements: {}, events: {} };
let writing = Promise.resolve();

function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
    }
  } catch (err) {
    console.error('Could not read data file:', err.message);
  }
}

function save() {
  const snapshot = JSON.stringify(db, null, 2);
  writing = writing.then(
    () =>
      new Promise((resolve) => {
        const tmp = DATA_FILE + '.tmp';
        fs.writeFile(tmp, snapshot, (err) => {
          if (err) {
            console.error('Write failed:', err.message);
            return resolve();
          }
          fs.rename(tmp, DATA_FILE, () => resolve());
        });
      }),
  );
  return writing;
}

/* ------------------------------------------------------------------ helpers */

const hmac = (payload, secret) =>
  crypto.createHmac('sha256', secret).update(payload).digest('hex');

function same(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function cleanUserId(value) {
  const id = String(value || '').trim().toLowerCase();
  return /^[a-z0-9._@+-]{3,120}$/.test(id) ? id : null;
}

function addMonth(fromIso, interval) {
  const d = new Date(fromIso);
  d.setUTCMonth(d.getUTCMonth() + (Number(interval) || 1));
  return d.toISOString();
}

function accessFor(rawId) {
  const id = cleanUserId(rawId);
  if (!id) return { userId: id, active: false, reason: 'invalid user id' };
  const e = db.entitlements[id];
  if (!e) return { userId: id, active: false, reason: 'no purchase on record' };
  const expired = e.expiresAt ? new Date(e.expiresAt) <= new Date() : false;
  return {
    userId: id,
    active: Boolean(e.active) && !expired,
    plan: e.productId,
    expiresAt: e.expiresAt,
    source: e.source,
    sourceId: e.sourceId,
    reason: expired ? 'expired' : e.active ? 'ok' : 'revoked',
  };
}

function grant(userId, product, sourceId) {
  const id = cleanUserId(userId);
  if (!id || !product) return null;
  const now = new Date().toISOString();
  const prev = db.entitlements[id] || {};
  const stillValid = prev.expiresAt ? new Date(prev.expiresAt) > new Date() : false;
  const from = stillValid ? prev.expiresAt : now;
  db.entitlements[id] = {
    userId: id,
    productId: product.id,
    active: true,
    source: 'payment',
    sourceId,
    startedAt: prev.startedAt || now,
    updatedAt: now,
    expiresAt: addMonth(from, product.interval),
  };
  save();
  return db.entitlements[id];
}

/* --------------------------------------------------------------- razorpay */

async function razorpay(method, endpoint, body) {
  if (!KEY_ID || !KEY_SECRET) {
    const err = new Error('Razorpay keys are not set on the server.');
    err.status = 503;
    throw err;
  }
  const res = await fetch('https://api.razorpay.com/v1' + endpoint, {
    method,
    headers: {
      Authorization: 'Basic ' + Buffer.from(KEY_ID + ':' + KEY_SECRET).toString('base64'),
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const reason = (data && data.error && data.error.description) || text || res.statusText;
    const err = new Error(`Razorpay ${method} ${endpoint} failed (${res.status}): ${reason}`);
    err.status = 502;
    throw err;
  }
  return data;
}

/* ------------------------------------------------------------ the payment page */

function page(userId, productId) {
  const product = PRODUCTS[productId] || PRODUCTS.psl_month;
  const rupees = Math.round(product.amount / 100);
  const safeUser = String(userId || '').replace(/[^a-zA-Z0-9._@+-]/g, '');
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#14509E">
<title>${BRAND} — Premium</title>
<script src="https://checkout.razorpay.com/v1/checkout.js"></script>
<style>
  :root{--ink:#0f1222;--muted:#5b6178;--line:#e6e8f0;--brand:#14509E;--ok:#0f9d58;--bad:#d93025}
  *{box-sizing:border-box}
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;
       background:#f5f8fc;color:var(--ink);line-height:1.5}
  .wrap{max-width:560px;margin:0 auto;padding:18px}
  .head{display:flex;align-items:center;gap:10px;font-weight:800;font-size:17px;padding:6px 0 14px}
  .dot{width:32px;height:32px;border-radius:9px;background:linear-gradient(135deg,#14509E,#0E8C7F);
       display:grid;place-items:center;color:#fff;font-size:14px}
  .card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:18px;margin-bottom:14px}
  h1{font-size:20px;margin:0 0 6px}
  .muted{color:var(--muted);font-size:14px}
  .tiny{color:var(--muted);font-size:12.5px}
  .pill{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700}
  .pill.ok{background:#e7f6ee;color:var(--ok)} .pill.bad{background:#fdeceb;color:var(--bad)}
  .kv{display:grid;grid-template-columns:120px 1fr;gap:6px 10px;font-size:14px;margin:12px 0}
  .kv dt{color:var(--muted)} .kv dd{margin:0;word-break:break-word}
  button{font:inherit;font-weight:700;border:0;border-radius:11px;padding:13px 16px;width:100%;
         background:var(--brand);color:#fff;margin-top:10px}
  button:disabled{opacity:.6}
  input{width:100%;padding:12px;border:1px solid var(--line);border-radius:11px;font-size:15px}
  .msg{font-size:13.5px;margin-top:10px;min-height:18px}
  .msg.err{color:var(--bad)} .msg.ok{color:var(--ok)}
  .price{font-size:32px;font-weight:800;letter-spacing:-.02em}
</style></head>
<body><div class="wrap">
  <div class="head"><span class="dot">PS</span><span>${BRAND}</span></div>

  <div class="card">
    <h1>Premium membership</h1>
    <div class="muted">Pay once, get 30 days of premium. Unlocks automatically — no code to send.</div>
    <div class="price" style="margin-top:14px">₹${rupees}</div>
    <div class="tiny">for 30 days</div>
    <button id="pay" ${safeUser ? '' : 'disabled'}>Pay ₹${rupees} securely</button>
    <div class="msg" id="msg"></div>
  </div>

  <div class="card" id="status" style="display:none">
    <div style="display:flex;justify-content:space-between;align-items:center">
      <strong>Status</strong><span class="pill bad" id="pill">checking…</span>
    </div>
    <dl class="kv"><dt>Device</dt><dd id="who"></dd><dt>Access ends</dt><dd id="until">—</dd></dl>
    <button class="ghost" id="refresh" style="background:#fff;color:#0f1222;border:1px solid var(--line)">Refresh</button>
  </div>

  <div class="tiny" style="text-align:center;margin-top:18px">${BUILD}</div>
</div>
<script>
  var USER = ${JSON.stringify(safeUser)};
  var PRODUCT = ${JSON.stringify(product.id)};
  var AMOUNT = ${product.amount};

  function msg(t, kind){ var el=document.getElementById('msg'); el.textContent=t||''; el.className='msg '+(kind||''); }

  function show(a){
    document.getElementById('status').style.display='block';
    document.getElementById('who').textContent = a.userId || USER;
    var pill=document.getElementById('pill');
    pill.textContent = a.active ? 'Premium active' : 'Not active';
    pill.className = 'pill ' + (a.active ? 'ok' : 'bad');
    document.getElementById('until').textContent = a.expiresAt
      ? new Date(a.expiresAt).toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'})
      : (a.active ? 'No expiry' : '—');
  }

  function check(){
    if(!USER) return;
    fetch('/api/access?userId=' + encodeURIComponent(USER), {cache:'no-store'})
      .then(function(r){ return r.json(); }).then(show).catch(function(){});
  }

  document.getElementById('refresh').onclick = check;

  document.getElementById('pay').onclick = function(){
    var btn = this; btn.disabled = true; msg('Opening checkout…');
    fetch('/api/orders', {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({productId: PRODUCT, userId: USER})})
      .then(function(r){ return r.json().then(function(j){ if(!r.ok) throw new Error(j.error||'Could not start the payment'); return j; }); })
      .then(function(o){
        var rzp = new Razorpay({
          key: o.keyId, order_id: o.orderId, amount: o.amount, currency: o.currency,
          name: '${BRAND}', description: o.label, prefill:{email:''},
          theme:{color:'#14509E'},
          handler: function(resp){
            msg('Confirming…');
            fetch('/api/verify/payment', {method:'POST', headers:{'Content-Type':'application/json'},
              body: JSON.stringify({razorpay_order_id: resp.razorpay_order_id,
                                    razorpay_payment_id: resp.razorpay_payment_id,
                                    razorpay_signature: resp.razorpay_signature})})
              .then(function(r){ return r.json().then(function(j){ if(!r.ok) throw new Error(j.error||'Verification failed'); return j; }); })
              .then(function(j){ msg('Payment successful — premium unlocked.', 'ok'); show(j.access); btn.disabled=false; })
              .catch(function(e){ msg(e.message, 'err'); btn.disabled=false; });
          },
          modal:{ ondismiss:function(){ btn.disabled=false; msg('Checkout closed.'); } }
        });
        rzp.on('payment.failed', function(r){ msg('Payment failed: ' + (r.error && r.error.description || 'unknown'), 'err'); btn.disabled=false; });
        rzp.open();
      })
      .catch(function(e){ msg(e.message, 'err'); btn.disabled=false; });
  };

  check();
  document.addEventListener('visibilitychange', function(){ if(!document.hidden) check(); });
</script>
</body></html>`;
}

/* ------------------------------------------------------------------- router */

function send(res, status, body, type) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': type || 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1_000_000) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function jsonBody(buf) {
  try {
    return buf.length ? JSON.parse(buf.toString('utf8')) : {};
  } catch {
    return null;
  }
}

async function handleWebhook(req, res, raw) {
  if (!WEBHOOK_SECRET) return send(res, 503, { error: 'Webhook secret is not set on the server.' });
  const signature = req.headers['x-razorpay-signature'] || '';
  if (!same(hmac(raw.toString('utf8'), WEBHOOK_SECRET), signature)) {
    console.warn('webhook: bad signature');
    return send(res, 400, { error: 'Invalid webhook signature' });
  }
  const event = jsonBody(raw);
  if (!event) return send(res, 400, { error: 'Invalid JSON' });

  const eventId =
    req.headers['x-razorpay-event-id'] || crypto.createHash('sha256').update(raw).digest('hex');
  if (db.events[eventId]) return send(res, 200, { status: 'duplicate' });

  try {
    const payment = event.payload && event.payload.payment && event.payload.payment.entity;
    if ((event.event === 'payment.captured' || event.event === 'order.paid') && payment) {
      const notes = payment.notes || {};
      const product = PRODUCTS[notes.product_id] || PRODUCTS.psl_month;
      db.payments[payment.id] = {
        id: payment.id,
        amount: payment.amount,
        status: payment.status,
        method: payment.method || null,
        userId: notes.user_id || null,
        productId: product.id,
        at: new Date().toISOString(),
      };
      const already = db.entitlements[cleanUserId(notes.user_id)] &&
        db.entitlements[cleanUserId(notes.user_id)].sourceId === payment.id;
      if (notes.user_id && !already) grant(notes.user_id, product, payment.id);
      save();
    } else if (event.event === 'payment.failed' && payment) {
      db.payments[payment.id] = { id: payment.id, status: 'failed', at: new Date().toISOString() };
      save();
    }
    db.events[eventId] = { event: event.event, at: new Date().toISOString() };
    save();
    console.log('webhook', event.event, 'ok');
    return send(res, 200, { status: 'ok' });
  } catch (err) {
    console.error('webhook failed:', err.message);
    return send(res, 500, { error: 'Handler failed' });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';

  try {
    if (req.method === 'POST' && p === '/webhooks/razorpay') {
      return handleWebhook(req, res, await readBody(req));
    }

    if (req.method === 'GET' && (p === '/' || p === '/premium')) {
      return send(res, 200, page(url.searchParams.get('u'), url.searchParams.get('p')), 'text/html; charset=utf-8');
    }

    if (req.method === 'GET' && p === '/health') {
      return send(res, 200, {
        status: 'ok',
        build: BUILD,
        keysConfigured: Boolean(KEY_ID && KEY_SECRET),
        webhookConfigured: Boolean(WEBHOOK_SECRET),
        adminConfigured: Boolean(ADMIN_TOKEN),
      });
    }

    if (req.method === 'GET' && p === '/api/config') {
      return send(res, 200, {
        build: BUILD,
        brand: BRAND,
        currency: CURRENCY,
        keyId: KEY_ID || null,
        keysConfigured: Boolean(KEY_ID && KEY_SECRET),
        products: Object.values(PRODUCTS),
      });
    }

    if (req.method === 'GET' && p === '/api/access') {
      const id = cleanUserId(url.searchParams.get('userId'));
      if (!id) return send(res, 400, { error: 'userId query parameter is required' });
      return send(res, 200, accessFor(id));
    }

    if (req.method === 'POST' && p === '/api/orders') {
      const body = jsonBody(await readBody(req));
      if (!body) return send(res, 400, { error: 'Invalid JSON body' });
      const product = PRODUCTS[body.productId];
      if (!product) return send(res, 400, { error: 'Unknown product' });
      const userId = cleanUserId(body.userId);
      if (!userId) return send(res, 400, { error: 'A valid userId is required' });
      if (!KEY_ID || !KEY_SECRET) return send(res, 503, { error: 'Razorpay keys are not set on the server.' });

      const order = await razorpay('POST', '/orders', {
        amount: product.amount,
        currency: CURRENCY,
        receipt: 'rcpt_' + Date.now(),
        notes: { product_id: product.id, user_id: userId },
      });
      db.orders[order.id] = {
        id: order.id,
        amount: product.amount,
        productId: product.id,
        userId,
        at: new Date().toISOString(),
      };
      save();
      return send(res, 200, {
        orderId: order.id,
        amount: product.amount,
        currency: CURRENCY,
        keyId: KEY_ID,
        label: product.label,
      });
    }

    if (req.method === 'POST' && p === '/api/verify/payment') {
      const body = jsonBody(await readBody(req));
      if (!body) return send(res, 400, { error: 'Invalid JSON body' });
      const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig } = body;
      if (!orderId || !paymentId || !sig) {
        return send(res, 400, { error: 'order id, payment id and signature are required' });
      }
      if (!same(hmac(orderId + '|' + paymentId, KEY_SECRET), sig)) {
        return send(res, 400, { error: 'Signature verification failed' });
      }
      const order = db.orders[orderId];
      if (!order) return send(res, 404, { error: 'Unknown order' });

      let payment = null;
      try {
        payment = await razorpay('GET', '/payments/' + paymentId);
      } catch (err) {
        console.warn('verify: could not fetch payment:', err.message);
      }
      if (payment) {
        if (!['captured', 'authorized'].includes(payment.status)) {
          return send(res, 409, { error: 'Payment is ' + payment.status + ', not successful yet' });
        }
        if (Number(payment.amount) !== Number(order.amount)) {
          return send(res, 409, { error: 'Paid amount does not match the order amount' });
        }
      }
      const product = PRODUCTS[order.productId] || PRODUCTS.psl_month;
      const existing = db.entitlements[order.userId];
      if (!existing || existing.sourceId !== paymentId) grant(order.userId, product, paymentId);
      db.payments[paymentId] = {
        id: paymentId,
        orderId,
        amount: order.amount,
        status: (payment && payment.status) || 'captured',
        userId: order.userId,
        productId: product.id,
        at: new Date().toISOString(),
      };
      save();
      return send(res, 200, { status: 'ok', access: accessFor(order.userId) });
    }

    if (req.method === 'GET' && p === '/admin/api/summary') {
      if (!ADMIN_TOKEN) return send(res, 503, { error: 'ADMIN_TOKEN is not set on the server.' });
      if (!same(req.headers['x-admin-token'] || '', ADMIN_TOKEN)) {
        return send(res, 401, { error: 'Bad or missing x-admin-token' });
      }
      const payments = Object.values(db.payments);
      const revenue = payments
        .filter((x) => x.status === 'captured')
        .reduce((s, x) => s + Number(x.amount || 0), 0);
      return send(res, 200, {
        build: BUILD,
        totals: {
          payments: payments.length,
          captured: payments.filter((x) => x.status === 'captured').length,
          revenuePaise: revenue,
          revenue: (revenue / 100).toFixed(2),
          entitlements: Object.keys(db.entitlements).length,
        },
        payments: payments.slice(-25),
        entitlements: Object.values(db.entitlements).slice(-25),
      });
    }

    return send(res, 404, { error: 'No such endpoint: ' + req.method + ' ' + p });
  } catch (err) {
    console.error(req.method, p, '-', err.message);
    return send(res, err.status || 500, { error: err.message || 'Internal error' });
  }
});

loadStore();
server.listen(PORT, () => {
  console.log(`\n  ${BRAND} — Razorpay gateway (${BUILD})`);
  console.log(`  listening on port ${PORT}`);
  console.log(`  data file: ${DATA_FILE}`);
  if (!KEY_ID || !KEY_SECRET) console.warn('  ! Razorpay keys missing — payments will fail until you set them');
  if (!WEBHOOK_SECRET) console.warn('  ! RAZORPAY_WEBHOOK_SECRET missing — webhooks will be rejected');
  if (!ADMIN_TOKEN) console.warn('  ! ADMIN_TOKEN missing — admin summary disabled');
});
