#!/usr/bin/env node
/**
 * Smoke test of the online (cloud) API against a deployed server — normally a Vercel PREVIEW on
 * its own Neon branch. Never point it at production: it creates a test license and test data.
 *
 *   node scripts/smoke-cloud.mjs --base https://<preview>.vercel.app --portal-password <PORTAL_ADMIN_PASSWORD>
 *       [--bypass <vercel protection bypass secret>] [--keep]
 *
 * What it checks, in order:
 *   1. portal login is required (401 without a token) and works with the password
 *   2. a test license can be created; activation returns a password HASH, never the password
 *   3. devices: cashier PC, admin PC, admin phone register; a 2nd phone waits (pending);
 *      approving it revokes the first phone (never more than 3 active)
 *   4. the till pushes rows (staff passwords stripped), the admin reads summary / products / records
 *   5. admin commands (stock in, new staff with a hash) reach the till, which acks them
 *   6. backups need an activated device; another license cannot download them
 * At the end the test license is suspended (use --keep to leave it active).
 */

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
    return acc;
  }, [])
);
const BASE = String(args.base || '').replace(/\/+$/, '');
if (!BASE || !args['portal-password']) {
  console.error('Usage: node scripts/smoke-cloud.mjs --base https://<preview>.vercel.app --portal-password <password> [--bypass <secret>] [--keep]');
  process.exit(2);
}
if (/omni-server-seven\.vercel\.app/i.test(BASE) && !args['i-know-this-is-production']) {
  console.error('Refusing to run against the production URL. Use a preview deployment.');
  process.exit(2);
}

const extra = args.bypass ? { 'x-vercel-protection-bypass': String(args.bypass) } : {};
let passed = 0;
const fails = [];

async function http(method, path, { token, body, form } = {}) {
  const headers = { ...extra, ...(token ? { authorization: `Bearer ${token}` } : {}) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${BASE}${path}`, { method, headers, body: form ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON (e.g. Vercel protection page) */
  }
  return { status: res.status, json, text };
}

function check(name, cond, info) {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    fails.push(name);
    console.log(`  FAIL ${name}${info !== undefined ? ` — ${typeof info === 'string' ? info : JSON.stringify(info).slice(0, 300)}` : ''}`);
  }
}

const rnd = () => Math.random().toString(36).slice(2, 10);
const today = (() => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();

async function main() {
  console.log(`Smoke test against ${BASE}\n`);

  console.log('1. Server and portal login');
  const health = await http('GET', '/api/health');
  check('server answers /api/health', health.status === 200 && health.json?.success, health.text.slice(0, 200));
  if (health.status !== 200 || !health.json) {
    console.log('\nThe server did not answer with JSON. If this is a Vercel preview, turn off Deployment Protection for previews or pass --bypass.');
    process.exit(1);
  }
  check('portal routes refuse without login', (await http('GET', '/api/admin/licenses')).status === 401);
  const login = await http('POST', '/api/portal-auth/login', { body: { password: args['portal-password'] } });
  check('portal login works', login.status === 200 && login.json?.token, login.json);
  const portal = login.json?.token;
  if (!portal) process.exit(1);

  console.log('\n2. Test license, activation');
  const created = await http('POST', '/api/admin/licenses', {
    token: portal,
    body: { userName: `SMOKE TEST ${new Date().toISOString().slice(0, 16)}`, whatsappNumber: '+920000000000', licenseType: 'monthly', adminPassword: 'smoke-pass-1' },
  });
  const lic = created.json?.data;
  check('license created', created.status === 201 || (created.status === 200 && lic?.key), created.json);
  if (!lic?.key) process.exit(1);
  const tillHw = `SMOKE-TILL-${rnd()}`;
  const act = await http('POST', '/api/license/activate', { body: { key: lic.key, hwid: tillHw, deviceName: 'Smoke till' } });
  check('activation ok', act.json?.ok === true, act.json);
  check('activation sends a password hash', /^pbkdf2\$sha256\$/.test(act.json?.adminUser?.passwordHash || ''), act.json?.adminUser);
  check('activation sends no plain password', act.json?.adminUser?.password === undefined);
  const val = await http('POST', '/api/license/validate', { body: { key: lic.key, hwid: tillHw } });
  check('validate sends no password data', !/pbkdf2|smoke-pass/.test(val.text));
  const listed = await http('GET', '/api/admin/licenses', { token: portal });
  check('portal list has no password data', !/pbkdf2|smoke-pass/.test(listed.text));

  console.log('\n3. Devices (3 roles, approve, revoke)');
  const reg = (body) => http('POST', '/api/v1/devices/register', { body: { licenseKey: lic.key, ...body } });
  check('stranger PC cannot register as till', (await reg({ role: 'cashier-desktop', fingerprint: 'NOT-ACTIVATED' })).status === 403);
  const till = await reg({ role: 'cashier-desktop', fingerprint: tillHw, name: 'Smoke till' });
  check('till registers (active)', till.json?.device?.status === 'active', till.json);
  check('wrong admin password refused', (await reg({ role: 'admin-desktop', fingerprint: 'SMOKE-ADMIN', adminUsername: 'admin', adminPassword: 'nope' })).status === 403);
  const adminPc = await reg({ role: 'admin-desktop', fingerprint: 'SMOKE-ADMIN', name: 'Smoke admin PC', adminUsername: 'admin', adminPassword: 'smoke-pass-1' });
  check('admin PC registers', adminPc.json?.device?.status === 'active', adminPc.json);
  const phone1 = await reg({ role: 'admin-mobile', fingerprint: 'SMOKE-PHONE-1', adminUsername: 'admin', adminPassword: 'smoke-pass-1' });
  const phone2 = await reg({ role: 'admin-mobile', fingerprint: 'SMOKE-PHONE-2', adminUsername: 'admin', adminPassword: 'smoke-pass-1' });
  check('first phone active', phone1.json?.device?.status === 'active');
  check('second phone waits (pending)', phone2.json?.device?.status === 'pending');
  const T = till.json?.token;
  const A = adminPc.json?.token;
  check('pending phone cannot read', (await http('GET', '/api/v1/admin/devices', { token: phone2.json?.token })).status === 403);
  check('till cannot use admin API', (await http('GET', '/api/v1/admin/devices', { token: T })).status === 403);
  const appr = await http('POST', `/api/v1/admin/devices/${phone2.json?.device?.id}/approve`, { token: A });
  check('admin approves second phone', appr.json?.device?.status === 'active', appr.json);
  check('first phone is out', (await http('GET', '/api/v1/devices/me', { token: phone1.json?.token })).status === 401);
  const devs = await http('GET', '/api/v1/admin/devices', { token: A });
  check('exactly 3 active devices', devs.json?.devices?.filter((d) => d.status === 'active').length === 3, devs.json);

  console.log('\n4. Till push, admin reads');
  const push = await http('POST', '/api/v1/sync/push', {
    token: T,
    body: {
      changes: [
        { entity: 'product', id: 'smoke_p1', data: { id: 'smoke_p1', name: 'Smoke Milk', price: 280, costPrice: 250, openingStock: 4, minThreshold: 10, unit: 'PCS', category: 'Dairy', updatedAt: new Date().toISOString() } },
        { entity: 'order', id: 'smoke_o1', data: { id: 'smoke_o1', totalAmount: 560, lines: [{ productId: 'smoke_p1', quantity: 2, unitPrice: 280 }] } },
        { entity: 'staff_user', id: 'smoke_u1', data: { id: 'smoke_u1', username: 'ali', name: 'Ali', role: 'cashier', permissions: '["pos_omnimart"]', isActive: true, passwordHash: 'pbkdf2$sha256$1$AA==$AA==' } },
        { entity: 'daily_report', id: today, data: { date: today, report: { netSales: 560, netProfit: 60, grossProfit: 60, totalOrdersCount: 1, paymentBreakdown: { cash: 560 }, topSellingItems: [] } } },
        { entity: 'nonsense', id: 'x', data: {} },
      ],
    },
  });
  check('push accepted 4, rejected 1', push.json?.accepted === 4 && push.json?.rejected?.length === 1, push.json);
  const daily = await http('GET', `/api/v1/admin/summary/daily?date=${today}`, { token: A });
  check('daily summary has the till report', daily.json?.report?.netSales === 560 && daily.json?.till?.name === 'Smoke till', daily.json);
  const prods = await http('GET', '/api/v1/admin/products?q=smoke', { token: A });
  check('admin sees the product', prods.json?.products?.[0]?.name === 'Smoke Milk', prods.json);
  const staff = await http('GET', '/api/v1/admin/records?entity=staff_user', { token: A });
  check('staff row arrived without password data', staff.json?.records?.length === 1 && !/pbkdf2/.test(JSON.stringify(staff.json)), staff.json);

  console.log('\n5. Admin commands to the till');
  const cmdId = `smoke_${rnd()}`;
  const c1 = await http('POST', '/api/v1/admin/commands', { token: A, body: { id: cmdId, type: 'stock.movement', payload: { productId: 'smoke_p1', productName: 'Smoke Milk', type: 'in', quantity: 24, unitCost: 250 } } });
  check('stock-in command accepted', c1.json?.command?.status === 'pending', c1.json);
  const again = await http('POST', '/api/v1/admin/commands', { token: A, body: { id: cmdId, type: 'stock.movement', payload: { productId: 'smoke_p1', type: 'in', quantity: 24 } } });
  check('same command id is not duplicated', again.json?.command?.id === cmdId);
  check('plain password in a staff command refused', (await http('POST', '/api/v1/admin/commands', { token: A, body: { id: `smoke_${rnd()}`, type: 'user.upsert', payload: { user: { username: 'sara', name: 'Sara', password: '1234' } } } })).status === 400);
  const hash = act.json?.adminUser?.passwordHash; // any valid hash will do for the format check
  const c2 = await http('POST', '/api/v1/admin/commands', { token: A, body: { id: `smoke_${rnd()}`, type: 'user.upsert', payload: { user: { username: 'sara', name: 'Sara', role: 'cashier', permissions: ['pos_omnimart'], passwordHash: hash } } } });
  check('staff command accepted', c2.json?.command?.status === 'pending', c2.json);
  check('admin list hides the hash', c2.json?.command?.payload?.user?.passwordHash === undefined && c2.json?.command?.payload?.user?.passwordSet === true);
  const pending = await http('GET', '/api/v1/sync/commands', { token: T });
  check('till receives 2 commands', pending.json?.commands?.length === 2, pending.json);
  check('till receives the hash to apply', pending.json?.commands?.some((c) => c.payload?.user?.passwordHash === hash));
  const ack = await http('POST', '/api/v1/sync/commands/ack', {
    token: T,
    body: { results: [{ id: cmdId, status: 'applied', result: { stockAfter: 28 } }, { id: c2.json?.command?.id, status: 'failed', error: 'smoke: refused on purpose' }] },
  });
  check('till acks', ack.json?.updated === 2, ack.json);
  const cmds = await http('GET', '/api/v1/admin/commands', { token: A });
  check('admin sees applied + refused', cmds.json?.commands?.some((c) => c.status === 'applied') && cmds.json?.commands?.some((c) => c.status === 'failed' && c.error), cmds.json);

  console.log('\n6. Backups');
  const form = () => {
    const f = new FormData();
    f.append('file', new Blob([Buffer.from('smoke backup')], { type: 'application/zip' }), 'smoke.zip');
    f.append('key', lic.key);
    return f;
  };
  check('upload without device refused', (await http('POST', '/api/backup/upload', { form: form() })).status === 403);
  const f2 = form();
  f2.append('hwid', tillHw);
  const up = await http('POST', '/api/backup/upload', { form: f2 });
  check('upload from the activated till', up.status === 201 || up.status === 200, up.json);
  const bid = up.json?.data?.id;
  check('backup id is random', /^bk_[a-z0-9]+_[0-9a-f]{24}$/.test(bid || ''), bid);
  check('download without device refused', (await http('GET', `/api/backup/${bid}/download`)).status === 403);
  const dl = await fetch(`${BASE}/api/backup/${bid}/download`, { headers: { ...extra, 'x-license-key': lic.key, 'x-device-hwid': tillHw } });
  check('download by its own till', dl.status === 200 && (await dl.text()) === 'smoke backup');
  const pdl = await fetch(`${BASE}/api/admin/licenses/${lic.id}/backups/${bid}/download`, { headers: { ...extra, authorization: `Bearer ${portal}` } });
  check('portal download with login', pdl.status === 200);
  // A second store, with its own activated PC, must not get the first store's backup
  const other = (await http('POST', '/api/admin/licenses', { token: portal, body: { userName: `SMOKE TEST other ${rnd()}`, whatsappNumber: '+920000000001', licenseType: 'monthly' } })).json?.data;
  const otherHw = `SMOKE-OTHER-${rnd()}`;
  await http('POST', '/api/license/activate', { body: { key: other?.key, hwid: otherHw } });
  const cross = await fetch(`${BASE}/api/backup/${bid}/download`, { headers: { ...extra, 'x-license-key': other?.key || '', 'x-device-hwid': otherHw } });
  check("another store's PC cannot download it", cross.status === 404, cross.status);
  check("another store's PC cannot register as this store's till", (await reg({ role: 'cashier-desktop', fingerprint: otherHw })).status === 403);

  if (!args.keep) {
    await http('POST', `/api/admin/licenses/${lic.id}/toggle`, { token: portal });
    if (other?.id) await http('POST', `/api/admin/licenses/${other.id}/toggle`, { token: portal });
    console.log(`\nTest licenses ${lic.key} and ${other?.key} suspended (pass --keep to leave them active).`);
  } else {
    console.log(`\nTest license kept: ${lic.key} (admin password smoke-pass-1).`);
  }
  console.log(`\n${passed} passed, ${fails.length} failed`);
  if (fails.length) {
    console.log('Failed:\n - ' + fails.join('\n - '));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('\nSmoke test crashed:', err);
  process.exit(1);
});
