/* 运行时冒烟：真实起一个进程内 app（dist 构建产物），经 HTTP 打真实 SQLite，覆盖所有 API 模块的读写路径。
   用法：npm run smoke:app   （先在 backend 下 npm run build；启动真实 app + 临时 SQLite，覆盖全部 API 模块的读写路径） */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-smoke-'));
process.env.NODE_ENV = 'development';
process.env.DB_PATH = path.join(tmp, 'village.db');
process.env.UPLOAD_DIR = path.join(tmp, 'uploads');
process.env.STATIC_DIR = path.join(tmp, 'public');
process.env.JWT_SECRET = 'smoke-secret-0123456789abcdef0123456789abcdef';
process.env.ADMIN_INIT_USERNAME = 'admin';
process.env.ADMIN_INIT_PASSWORD = 'Smoke@123456';
process.env.ADMIN_INIT_NAME = '系统管理员';
fs.mkdirSync(process.env.UPLOAD_DIR, { recursive: true });
fs.mkdirSync(process.env.STATIC_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.STATIC_DIR, 'index.html'), '<!doctype html><html><body><div id="app">smoke-spa</div></body></html>');

const { runMigrations } = require('../dist/db/migrate.js');
const { withTransaction, closeDb } = require('../dist/config/db.js');
const { createApp } = require('../dist/app.js');
const { hashPassword } = require('../dist/utils/crypto.js');

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || !detail ? '' : '  <<< ' + detail));
}
function expect(name, cond, detail) { record(name, !!cond, detail); }

/** 异步跑一个子进程并收集输出（不能用 execFileSync：会阻塞本进程里的 app 事件循环） */
function runNode(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      resolve({ code: -1, stdout, stderr: stderr + '\n[timeout]' });
    }, 90000);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + '\n' + String(e && e.message) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// 生成合法 18 位身份证（GB 11643 校验码）
function makeId(prefix17) {
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const codes = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(prefix17[i]) * w[i];
  return prefix17 + codes[sum % 11];
}

async function main() {
  await runMigrations();
  await withTransaction(async (conn) => {
    const [r] = await conn.execute('INSERT INTO sys_user (username, password_hash, real_name, status, is_admin) VALUES (?,?,?,1,1)', [
      process.env.ADMIN_INIT_USERNAME, hashPassword(process.env.ADMIN_INIT_PASSWORD), process.env.ADMIN_INIT_NAME,
    ]);
    const [role] = await conn.query('SELECT id FROM sys_role WHERE code = ?', ['SYSTEM_ADMIN']);
    await conn.execute('INSERT OR IGNORE INTO sys_user_role (user_id, role_id) VALUES (?,?)', [r.insertId, role[0].id]);
  });

  const app = createApp();
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  // MCP 工具内部是「回请求自己的 REST」；随机端口下必须告诉它真实监听地址（懒读取）。
  process.env.MCP_INTERNAL_BASE = base;
  let token = null;

  async function api(method, p, body, headers = {}) {
    const h = { ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON（文件流） */ }
    return { status: res.status, json, text, headers: res.headers };
  }

  /** multipart 上传（Excel 导入）；不手写 Content-Type，让 fetch 带 boundary */
  async function apiMultipart(p, formData) {
    const h = {};
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method: 'POST', headers: h, body: formData });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, json, text, headers: res.headers };
  }

  // 把「应为成功」的调用收集起来统一判定：HTTP 2xx 且业务 code 为 0/undefined
  const expectOk = (name, r) => expect(name, r.status < 400 && (r.json == null || r.json.code === 0 || r.json.code === undefined), `HTTP ${r.status} ${r.text.slice(0, 180)}`);

  try {
    // ---------- 登录 ----------
    let r = await api('POST', '/api/auth/login', { username: 'admin', password: 'Smoke@123456' });
    expectOk('POST /api/auth/login', r);
    token = r.json?.data?.token;
    expect('login token present', typeof token === 'string' && token.length > 20, JSON.stringify(r.json).slice(0, 120));
    expectOk('GET /api/auth/me', await api('GET', '/api/auth/me'));
    r = await api('PUT', '/api/auth/password', { oldPassword: 'bad-old', newPassword: 'Whatever@123' });
    expect('PUT /api/auth/password (wrong old) -> 400 OLD_PASSWORD_WRONG', r.status === 400 && r.json?.errorCode === 'OLD_PASSWORD_WRONG', `HTTP ${r.status} ${r.text.slice(0, 160)}`);
    // 404/401 路径
    r = await api('GET', '/api/persons/999999');
    expect('GET /api/persons/999999 -> 404', r.status === 404 && r.json?.errorCode, `HTTP ${r.status} ${r.text.slice(0, 100)}`);
    {
      const save = token; token = null;
      r = await api('GET', '/api/persons');
      expect('GET /api/persons without token -> 401', r.status === 401 || r.status === 403, `HTTP ${r.status}`);
      token = save;
    }
    r = await api('GET', '/api/definitely-not-a-route');
    expect('unknown route -> 404 JSON', r.status === 404 && r.json != null, `HTTP ${r.status}`);

    // ---------- 只读接口全量 ----------
    const getEndpoints = [
      '/api/users', '/api/users/roles', '/api/users/permissions',
      '/api/persons?page=1&pageSize=10', '/api/persons/offline-bundle', '/api/persons/meta/options',
      '/api/families', '/api/families/reconcile', '/api/grids', '/api/grids/villages',
      '/api/tags/categories', '/api/tags/definitions', '/api/tags/history',
      '/api/key-groups/quick', '/api/key-groups/query?tagCodes=PARTY_MEMBER',
      '/api/statistics/dashboard', '/api/statistics/distributions', '/api/statistics/changes', '/api/statistics/imports',
      '/api/ledgers/meta', '/api/ledgers/records', '/api/ledgers/stats',
      '/api/reports/monthly/list', '/api/reports/monthly?month=2026-12',
      '/api/quality/summary', '/api/quality/list',
      '/api/audit-logs', '/api/pending', '/api/pending/summary',
      '/api/excel/import-tasks', '/api/excel/export-fields', '/api/excel/export-tasks',
      '/api/status-rules', '/api/mcp/tokens', '/api/mcp/manifest',
    ];
    for (const p of getEndpoints) expectOk('GET ' + p, await api('GET', p));

    // ---------- 月度快照 ----------
    // 空库时 /monthly/list 不会走到第二条 IN 查询（list.length=0），必须先生成快照，
    // 才能覆盖「MySQL 式 IN (?) 数组绑定在 better-sqlite3 报 Too many parameter values」的回归。
    r = await api('POST', '/api/reports/monthly/snapshot', { month: '2026-11' });
    expectOk('POST /api/reports/monthly/snapshot', r);
    r = await api('GET', '/api/reports/monthly/list?limit=12');
    expect(
      'GET /api/reports/monthly/list (after snapshot)',
      r.status === 200 && Array.isArray(r.json?.data?.list) && r.json.data.list.some((x) => x.month === '2026-11'),
      `HTTP ${r.status} ${r.text.slice(0, 180)}`
    );
    expectOk('GET /api/reports/monthly?month=2026-11 (snapshot read)', await api('GET', '/api/reports/monthly?month=2026-11'));

    // ---------- 网格 ----------
    r = await api('POST', '/api/grids', { gridNo: 'G-SMOKE-1', name: '冒烟网格', manager: '张管理', staff: '李员' });
    expectOk('POST /api/grids', r);
    const gridId = r.json?.data?.id;
    expect('grid id', Number.isInteger(gridId), JSON.stringify(r.json));

    // ---------- 人员：带幂等键建档 + 重放 ----------
    const idA = makeId('11010519491231002'); // 与常用示例同前缀，校验位算出
    const personA = { name: '张测试', gender: 'MALE', idCard: idA, phone: '13800001111', village: '冒烟村', gridId };
    r = await api('POST', '/api/persons', personA, { 'X-Idempotency-Key': 'smoke-person-a' });
    expectOk('POST /api/persons (A, idempotent)', r);
    const idA_server = r.json?.data?.id;
    expect('person A id', Number.isInteger(idA_server), JSON.stringify(r.json).slice(0, 200));
    r = await api('POST', '/api/persons', personA, { 'X-Idempotency-Key': 'smoke-person-a' });
    expectOk('POST /api/persons (A replay same key)', r);
    expect('replay returns same id', r.json?.data?.id === idA_server, JSON.stringify(r.json).slice(0, 200));

    // 重复身份证 -> 应 409 DUPLICATE_ID_CARD（验证 SQLite 错误映射）
    r = await api('POST', '/api/persons', { name: '王重复', gender: 'MALE', idCard: idA });
    expect('duplicate idCard -> 409 DUPLICATE_ID_CARD', r.status === 409 && r.json?.errorCode === 'DUPLICATE_ID_CARD', `HTTP ${r.status} ${r.text.slice(0, 160)}`);

    // 无身份证 -> 转入待核查
    r = await api('POST', '/api/persons', { name: '无证待查', gender: 'FEMALE', village: '冒烟村', gridId });
    expectOk('POST /api/persons (no idCard -> pending)', r);
    expect('no-idcard person not created as person?', r.status < 500, `HTTP ${r.status}`);
    expectOk('GET /api/pending (after no-idcard create)', await api('GET', '/api/pending'));

    // 第二人（女）
    const idB = makeId('11010519491231003');
    r = await api('POST', '/api/persons', { name: '李测试', gender: 'FEMALE', idCard: idB, phone: '13800002222', village: '冒烟村', gridId });
    expectOk('POST /api/persons (B)', r);
    const idB_server = r.json?.data?.id;
    expect('person B id', Number.isInteger(idB_server), JSON.stringify(r.json).slice(0, 200));

    expectOk('GET /api/persons/:id (A)', await api('GET', '/api/persons/' + idA_server));
    expectOk('GET /api/persons/:id/changes (A)', await api('GET', '/api/persons/' + idA_server + '/changes'));
    expectOk('GET /api/persons/offline-bundle (after persons)', await api('GET', '/api/persons/offline-bundle'));
    expectOk('GET /api/statistics/dashboard (after persons)', await api('GET', '/api/statistics/dashboard'));

    // ---------- 家庭 ----------
    r = await api('POST', '/api/families', { address: '冒烟路 1 号', gridId, headPersonId: idA_server });
    expectOk('POST /api/families', r);
    const fid = r.json?.data?.id;
    expect('family id', Number.isInteger(fid), JSON.stringify(r.json).slice(0, 200));
    expectOk('POST /api/families/:id/members', await api('POST', `/api/families/${fid}/members`, { personId: idB_server, relation: 'SPOUSE' }));
    expectOk('GET /api/families/:id', await api('GET', '/api/families/' + fid));
    expectOk('GET /api/families/reconcile (after members)', await api('GET', '/api/families/reconcile'));
    expectOk('POST /api/families/auto-group (dryRun)', await api('POST', '/api/families/auto-group', { scope: 'UNFAMILIED', gridId, addressField: 'hukou', minSize: 1, dryRun: 1 }));

    // ---------- 标签 ----------
    let defs = (await api('GET', '/api/tags/definitions')).json?.data;
    const tagList = Array.isArray(defs) ? defs : (defs?.list || defs?.items || []);
    expect('tag definitions non-empty', tagList.length > 0, JSON.stringify(defs).slice(0, 120));
    const personTag = tagList.find((t) => (t.object_type || t.objectType) === 'PERSON') || tagList[0];
    const tagId = personTag?.id;
    expect('found PERSON tag id', Number.isInteger(tagId), JSON.stringify(personTag));
    expectOk('POST /api/persons/:id/tags (A)', await api('POST', `/api/persons/${idA_server}/tags`, { tagId, effectDate: '2026-12-01', basis: '冒烟' }, { 'X-Idempotency-Key': 'smoke-tag-a' }));
    expectOk('POST /api/persons/:id/tags (A replay)', await api('POST', `/api/persons/${idA_server}/tags`, { tagId, effectDate: '2026-12-01', basis: '冒烟' }, { 'X-Idempotency-Key': 'smoke-tag-a' }));
    expectOk('POST /api/persons/batch-tags (ADD)', await api('POST', '/api/persons/batch-tags', { personIds: [idA_server, idB_server], tagIds: [tagId], action: 'ADD', basis: '冒烟批量' }));
    expectOk('GET /api/key-groups/query?tagCodes=...', await api('GET', '/api/key-groups/query?tagCodes=' + encodeURIComponent(personTag.code || 'PARTY_MEMBER')));
    expectOk('GET /api/tags/history (after)', await api('GET', '/api/tags/history'));

    // 新建标签：建 -> 切换 -> 改 -> 删
    const cats = (await api('GET', '/api/tags/categories')).json?.data;
    const catList = Array.isArray(cats) ? cats : (cats?.list || []);
    const catId = catList[0]?.id;
    r = await api('POST', '/api/tags/definitions', { categoryId: catId, name: '冒烟标签', code: 'SMOKE_TAG_1', objectType: 'PERSON', color: '#3978F6' });
    expectOk('POST /api/tags/definitions', r);
    const newTagId = r.json?.data?.id;
    if (Number.isInteger(newTagId)) {
      expectOk('PUT /api/tags/definitions/:id', await api('PUT', '/api/tags/definitions/' + newTagId, { categoryId: catId, name: '冒烟标签2', code: 'SMOKE_TAG_1', objectType: 'PERSON', color: '#112233' }));
      expectOk('POST /api/tags/definitions/:id/toggle', await api('POST', '/api/tags/definitions/' + newTagId + '/toggle'));
      expectOk('DELETE /api/tags/definitions/:id', await api('DELETE', '/api/tags/definitions/' + newTagId));
    }

    // ---------- 状态变更 ----------
    expectOk('POST /api/persons/:id/status (B -> MOVED_OUT)', await api('POST', `/api/persons/${idB_server}/status`, { status: 'MOVED_OUT', statusDate: '2026-12-01', reason: '冒烟迁出' }));
    expectOk('GET /api/persons/:id (B after)', await api('GET', '/api/persons/' + idB_server));
    expectOk('GET /api/families/reconcile (after status)', await api('GET', '/api/families/reconcile'));
    r = await api('POST', '/api/persons/batch-status', { personIds: [idA_server, idB_server], status: 'NORMAL', statusDate: '2026-12-05', reason: '冒烟恢复' });
    expectOk('POST /api/persons/batch-status (-> NORMAL)', r);
    const undoToken = r.json?.data?.undoToken || r.json?.data?.token;
    if (undoToken) {
      expectOk('POST /api/persons/batch-status/undo', await api('POST', '/api/persons/batch-status/undo', { token: undoToken }));
    } else {
      record('POST /api/persons/batch-status/undo (skipped: no token field)', true, 'data=' + JSON.stringify(r.json?.data).slice(0, 160));
    }

    // ---------- 台账 ----------
    const meta = (await api('GET', '/api/ledgers/meta')).json?.data;
    const catsMeta = Array.isArray(meta) ? meta : (meta?.categories || []);
    const c0 = catsMeta[0] || {};
    const wt = (c0.workTypes || c0.work_types || [])[0] || {};
    const category = c0.code || c0.value || 'PARTY';
    const workType = wt.code || wt.value || 'VISIT';
    r = await api('POST', '/api/ledgers/records', { category, workType, recordDate: '2026-12-10', location: '冒烟村', title: '冒烟台账', detail: '验证 NOW/CURDATE/DATE_FORMAT', laborCost: 12.5, invoiceCost: 3, invoiceNo: 'INV-1', responsible: '张管理', remark: 'r', attachmentIds: [] });
    expectOk('POST /api/ledgers/records', r);
    const ledgerId = r.json?.data?.id;
    if (Number.isInteger(ledgerId)) {
      expectOk('GET /api/ledgers/records/:id', await api('GET', '/api/ledgers/records/' + ledgerId));
      expectOk('PUT /api/ledgers/records/:id', await api('PUT', '/api/ledgers/records/' + ledgerId, { category, workType, recordDate: '2026-12-11', title: '冒烟台账改', laborCost: 20, invoiceCost: 0, attachmentIds: [] }));
    }
    expectOk('GET /api/ledgers/records?category=...', await api('GET', `/api/ledgers/records?category=${encodeURIComponent(category)}&workType=${encodeURIComponent(workType)}`));
    expectOk('GET /api/ledgers/stats', await api('GET', '/api/ledgers/stats'));
    expectOk('GET /api/ledgers/stats?category month', await api('GET', `/api/ledgers/stats?category=${encodeURIComponent(category)}&month=2026-12`));

    // ---------- 报表/快照 ----------
    expectOk('POST /api/reports/monthly/snapshot', await api('POST', '/api/reports/monthly/snapshot', { month: '2026-12' }));
    expectOk('GET /api/reports/monthly?month=2026-12 (after)', await api('GET', '/api/reports/monthly?month=2026-12'));
    expectOk('GET /api/reports/monthly/list (after)', await api('GET', '/api/reports/monthly/list'));

    // ---------- 质量 ----------
    expectOk('GET /api/quality/summary (after)', await api('GET', '/api/quality/summary'));
    expectOk('GET /api/quality/list (after)', await api('GET', '/api/quality/list'));

    // ---------- MCP 令牌 ----------
    r = await api('POST', '/api/mcp/tokens', { name: '冒烟令牌', scope: 'read', expiresInDays: 7 });
    expectOk('POST /api/mcp/tokens', r);
    const tokId = r.json?.data?.id;
    const mcpToken = r.json?.data?.token;
    expect('mcp token id', Number.isInteger(tokId), JSON.stringify(r.json).slice(0, 160));
    expect('mcp token plaintext present', typeof mcpToken === 'string' && mcpToken.startsWith('vpm_'), JSON.stringify(r.json).slice(0, 160));
    // 用只读令牌把全部可见 MCP 工具真打一遍：工具内部是回请求自己的 REST，
    // 单测 mock 掉这层，只有运行时冒烟能证明「SQLite 改造后每个工具的路由/查询都还通」。
    if (typeof mcpToken === 'string') {
      const res = await runNode([path.join(__dirname, 'mcp-smoke.mjs')], {
        MCP_URL: base + '/api/mcp',
        MCP_TOKEN: mcpToken,
      });
      const sum = res.stdout.split('\n').find((l) => l.includes('汇总')) || '';
      const okCount = /OK (\d+)/.exec(sum)?.[1];
      expect('MCP tools smoke (read scope) all ok', res.code === 0 && /FAIL 0/.test(sum), (sum.trim() + ' | ' + (res.stdout.split('\n').slice(-4).join(' / ')) + ' | ' + res.stderr.slice(0, 500)).slice(0, 1500));
      if (okCount) record('MCP tools ok count', true, 'OK ' + okCount);
    }
    expectOk('GET /api/mcp/tokens (after)', await api('GET', '/api/mcp/tokens'));
    if (Number.isInteger(tokId)) expectOk('DELETE /api/mcp/tokens/:id', await api('DELETE', '/api/mcp/tokens/' + tokId));

    // ---------- 状态联动规则 / 审计 ----------
    expectOk('GET /api/status-rules (after)', await api('GET', '/api/status-rules'));
    expectOk('GET /api/audit-logs (after)', await api('GET', '/api/audit-logs'));

    // ---------- Excel 模板/导出 ----------
    r = await api('GET', '/api/excel/template');
    expect('GET /api/excel/template (binary ok)', r.status === 200 && r.text.length > 500, `HTTP ${r.status} len=${r.text.length}`);
    r = await api('GET', '/api/excel/import-tasks');
    expectOk('GET /api/excel/import-tasks (after)', r);
    expectOk('GET /api/excel/export-tasks', await api('GET', '/api/excel/export-tasks'));
    expectOk('GET /api/excel/export-fields', await api('GET', '/api/excel/export-fields'));

    // ---------- Excel：名单更新与打标签合并（v2.9.1） ----------
    {
      const mergeTag =
        tagList.find((t) => String(t.code) === 'VETERAN' && t.enabled !== 0 && Number(t.id) !== Number(tagId)) ||
        tagList.find((t) => Number(t.id) !== Number(tagId));
      const ExcelJS = require('exceljs');
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('名单');
      ws.addRow([
        '姓名', '身份证号', '性别', '出生日期', '手机号', '备用手机号', '户籍地址', '实际居住地址',
        '所属村庄', '网格编号', '人员类别', '依据/备注', '生效日期',
      ]);
      ws.addRow([
        '张测试', idA, '男', '', '13800009999', '', '', '', '', '',
        mergeTag ? mergeTag.name : '', '冒烟合并导入', '2026-12-16',
      ]);
      const buf = await wb.xlsx.writeBuffer();
      const fd = new FormData();
      fd.append(
        'file',
        new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        'merge-smoke.xlsx'
      );
      fd.append('applyMode', 'ACTIVE');
      r = await apiMultipart('/api/excel/import-update/preview', fd);
      expectOk('POST /api/excel/import-update/preview (merge)', r);
      const mergeBatchId = r.json?.data?.batchId;
      expect('merge preview tagAdd=1', r.json?.data?.counts?.tagAdd === 1, JSON.stringify(r.json?.data?.counts));
      expect('merge preview batchId', Number.isInteger(mergeBatchId), JSON.stringify(r.json?.data || {}).slice(0, 160));
      if (Number.isInteger(mergeBatchId)) {
        r = await api('POST', '/api/excel/import-update/apply', {
          batchId: mergeBatchId, fields: ['phone'], applyTags: true,
        });
        expectOk('POST /api/excel/import-update/apply (merge)', r);
        expect('merge apply tagged=1', r.json?.data?.tagged === 1, JSON.stringify(r.json?.data));
        r = await api('GET', '/api/persons/' + idA_server);
        let pd = r.json?.data || {};
        let active = (pd.tags || []).filter((t) => t.status === 'ACTIVE');
        expect('merge apply phone updated', pd.phone === '13800009999', JSON.stringify(pd).slice(0, 200));
        expect('merge apply tag added', !mergeTag || active.some((t) => Number(t.id) === Number(mergeTag.id)), JSON.stringify(active).slice(0, 200));

        r = await api('POST', `/api/excel/import-update/${mergeBatchId}/undo`, {});
        expectOk('POST /api/excel/import-update/:id/undo (merge)', r);
        r = await api('GET', '/api/persons/' + idA_server);
        pd = r.json?.data || {};
        active = (pd.tags || []).filter((t) => t.status === 'ACTIVE');
        expect('merge undo phone restored', pd.phone === '13800001111', JSON.stringify(pd).slice(0, 200));
        expect('merge undo tag removed', !mergeTag || !active.some((t) => Number(t.id) === Number(mergeTag.id)), JSON.stringify(active).slice(0, 200));
      }
      expectOk('GET /api/excel/import-update/batches (merge)', await api('GET', '/api/excel/import-update/batches?page=1&pageSize=5'));
      r = await api('GET', '/api/excel/template/update');
      expect('GET /api/excel/template/update (binary)', r.status === 200 && r.text.length > 500, `HTTP ${r.status} len=${r.text.length}`);
    }

    // ---------- 退役军人与优抚对象补充字段（V036） ----------
    {
      const ExcelJS = require('exceljs');
      // 1) 建档时直接带 V036 字段：入伍/退伍时间精确到月，身份类别存字典码
      const idC = makeId('11010519491231004');
      r = await api('POST', '/api/persons', {
        name: '赵退役', gender: 'MALE', idCard: idC, village: '冒烟村', gridId,
        enlistDate: '1975-01', dischargeDate: '1978-03', preferentialIdentity: 'COMBAT_PARTICIPANT',
      });
      expectOk('POST /api/persons (veteran fields)', r);
      const idC_server = r.json?.data?.id;
      expect('veteran person id', Number.isInteger(idC_server), JSON.stringify(r.json).slice(0, 200));
      r = await api('GET', '/api/persons/' + idC_server);
      const pdC = r.json?.data || {};
      expect(
        'person detail returns enlist/discharge/preferential',
        pdC.enlistDate === '1975-01' && pdC.dischargeDate === '1978-03' && pdC.preferentialIdentity === 'COMBAT_PARTICIPANT',
        JSON.stringify({ e: pdC.enlistDate, d: pdC.dischargeDate, p: pdC.preferentialIdentity })
      );

      // 2) 名单更新导入：源表用中文年月与带序号的优抚类别，「17.无」视为未填
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('名单');
      ws.addRow(['姓名', '身份证号', '入伍时间', '退伍时间', '系统内身份类别']);
      ws.addRow(['赵退役', idC, '1975年01月', '1978年3月', '13.60周岁以上农村籍退役士兵']);
      ws.addRow(['张测试', idA, '1980-06', '', '17.无']);
      const buf = await wb.xlsx.writeBuffer();
      const fd = new FormData();
      fd.append(
        'file',
        new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        'veteran-smoke.xlsx'
      );
      r = await apiMultipart('/api/excel/import-update/preview', fd);
      expectOk('POST /api/excel/import-update/preview (veteran fields)', r);
      const vb = r.json?.data?.batchId;
      expect('veteran preview batchId', Number.isInteger(vb), JSON.stringify(r.json?.data || {}).slice(0, 160));
      if (Number.isInteger(vb)) {
        r = await api('POST', '/api/excel/import-update/apply', {
          batchId: vb,
          fields: ['enlist_date', 'discharge_date', 'preferential_identity'],
          applyTags: false,
        });
        expectOk('POST /api/excel/import-update/apply (veteran fields)', r);
        r = await api('GET', '/api/persons/' + idC_server);
        const pdC2 = r.json?.data || {};
        expect(
          'veteran import normalized to dict code + YYYY-MM',
          pdC2.enlistDate === '1975-01' && pdC2.dischargeDate === '1978-03' && pdC2.preferentialIdentity === 'RURAL_VETERAN_60',
          JSON.stringify({ e: pdC2.enlistDate, d: pdC2.dischargeDate, p: pdC2.preferentialIdentity })
        );
        r = await api('GET', '/api/persons/' + idA_server);
        const pdA = r.json?.data || {};
        expect(
          '「17.无」按未填处理、不写库（张测试身份类别仍为空）',
          !pdA.preferentialIdentity,
          JSON.stringify(pdA.preferentialIdentity)
        );
        r = await api('POST', `/api/excel/import-update/${vb}/undo`, {});
        expectOk('POST /api/excel/import-update/:id/undo (veteran fields)', r);
        r = await api('GET', '/api/persons/' + idC_server);
        const pdC3 = r.json?.data || {};
        expect(
          'veteran undo restored',
          pdC3.enlistDate === '1975-01' && pdC3.preferentialIdentity === 'COMBAT_PARTICIPANT',
          JSON.stringify({ e: pdC3.enlistDate, p: pdC3.preferentialIdentity })
        );
      }
    }

    // ---------- Excel：专项台账导入（同样覆盖 IN (?) 占位符修复） ----------
    {
      const ExcelJS = require('exceljs');
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('残疾人台账');
      ws.addRow(['姓名', '身份证号', '残疾类别', '残疾等级', '残疾证号', '监护人', '监护人手机', '银行账号', '发放金额', '备注']);
      ws.addRow(['张测试', idA, '视力', '一级', '', '', '', '', '', '']);
      const buf = await wb.xlsx.writeBuffer();
      const fd = new FormData();
      fd.append(
        'file',
        new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        'special-smoke.xlsx'
      );
      fd.append('type', 'disability');
      r = await apiMultipart('/api/excel/import-special', fd);
      expectOk('POST /api/excel/import-special (disability)', r);
      expect('special import updated=1', r.json?.data?.updated === 1, JSON.stringify(r.json?.data || {}).slice(0, 200));
      r = await api('GET', '/api/persons/' + idA_server);
      const active = ((r.json?.data || {}).tags || []).filter((t) => t.status === 'ACTIVE');
      expect(
        'special import adds 残疾人 tag',
        active.some((t) => String(t.code) === 'DISABLED_PERSON'),
        JSON.stringify(active).slice(0, 200)
      );
      r = await api('GET', '/api/persons/' + idA_server);
      expect(
        'GET /api/persons/:id (with disability row)',
        r.status === 200 && r.json?.data?.disability != null,
        `HTTP ${r.status} ${r.text.slice(0, 200)}`
      );
    }

    // ---------- 静态前端（单容器托管） ----------
    r = await api('GET', '/');
    expect('GET / serves SPA index.html', r.status === 200 && r.text.includes('smoke-spa'), `HTTP ${r.status} ${r.text.slice(0, 80)}`);
    r = await api('GET', '/some/spa/route');
    expect('GET /some/spa/route falls back to index.html', r.status === 200 && r.text.includes('smoke-spa'), `HTTP ${r.status} ${r.text.slice(0, 80)}`);
    r = await api('GET', '/api/health');
    expect('GET /api/health', r.status === 200 && r.json?.status === 'UP', r.text.slice(0, 120));
    r = await api('GET', '/assets/app.js');
    expect('GET unknown /assets/* -> 404 (not SPA html)', r.status === 404 || !r.text.includes('smoke-spa'), `HTTP ${r.status} len=${r.text.length}`);
  } catch (e) {
    record('smoke script crashed', false, e && e.stack || String(e));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    try { closeDb(); } catch { /* ignore */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const failed = results.filter((x) => !x.ok);
  console.log(`\n==== APP SMOKE: ${results.length - failed.length}/${results.length} ok, ${failed.length} failed ====`);
  for (const f of failed) console.log(' FAILED: ' + f.name + ' :: ' + (f.detail || ''));
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
