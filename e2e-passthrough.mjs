/**
 * 响应透传完整性：同一资源"直连 DSH" vs "穿网关"逐字节比对。
 * 1) 页面 HTML 全文比对（含头部/正文）
 * 2) 页面引用的静态资源（JS/CSS）比对——大 body + 分块传输
 * 3) 响应头逐项比对（除网关注入的 x-gateway-instance / dgw_*）
 */
import { request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';

const DSH_PORT = 3099;
const GW_PORT = Number(process.env.GW_PORT ?? 8791);
const DSH_TOKEN = process.env.DSH_TOKEN ?? '';

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = httpRequest({ hostname: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body,
          sha: createHash('sha256').update(body).digest('hex').slice(0, 16),
          size: body.length,
        });
      });
    });
    r.on('error', reject);
    r.end();
  });
}

function check(label, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
}

const normalizeHeaders = (h) => {
  const out = {};
  for (const [k, v] of Object.entries(h)) {
    // 网关注入/易变头排除
    if (['x-gateway-instance', 'date', 'connection', 'keep-alive', 'transfer-encoding'].includes(k)) continue;
    if (k.startsWith('dgw_')) continue;
    // set-cookie 里剔除网关注入的 dgw_* 条目（亲和/登录是网关合法注入）
    if (k === 'set-cookie') {
      const list = (Array.isArray(v) ? v : [v]).filter((c) => !c.startsWith('dgw_'));
      if (list.length === 0) continue;
      out[k] = list;
      continue;
    }
    out[k] = v;
  }
  return JSON.stringify(out);
};

// ---------- 前置：登录（两个通道各换各的票——cookie 名按 Host 权威绑定） ----------
const dshLogin = await get(DSH_PORT, `/?token=${DSH_TOKEN}`);
const dshCookie = (dshLogin.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');
check('DSH 登录凭证（直连通道）', dshCookie.length > 0, `cookies=${dshCookie.length}B`);

const gwLogin = await new Promise((resolve, reject) => {
  const r = httpRequest(
    { hostname: '127.0.0.1', port: GW_PORT, path: '/__gw/login', method: 'POST', headers: { 'content-type': 'application/json' } },
    (res) => {
      res.resume();
      const raw = res.headers['set-cookie'] ?? [];
      const list = Array.isArray(raw) ? raw : [raw];
      const m = /dgw_auth=([^;]+)/.exec(list[0] ?? '');
      res.on('end', () => resolve(m?.[1] ?? ''));
    },
  );
  r.on('error', reject);
  r.end(JSON.stringify({ password: 'e2e-pass' }));
});
check('网关登录', gwLogin.length > 0, `auth=${gwLogin.length}B`);

// 网关通道的 DSH 票：穿网关换（绑定网关权威）
const dshLoginGw = await get(GW_PORT, `/?token=${DSH_TOKEN}`, { cookie: `dgw_auth=${gwLogin}` });
const dshCookieGw = (dshLoginGw.headers['set-cookie'] ?? []).filter((c) => !c.startsWith('dgw_')).map((c) => c.split(';')[0]).join('; ');
check('DSH 登录凭证（网关通道）', dshCookieGw.length > 0, `cookies=${dshCookieGw.length}B`);

const cookie = `dgw_auth=${gwLogin}; ${dshCookieGw}`;

// ---------- 1. 页面 HTML 全文比对 ----------
const direct = await get(DSH_PORT, '/', { cookie: dshCookie });
const viaGw = await get(GW_PORT, '/', { cookie });
check('HTML 状态一致', direct.status === viaGw.status, `direct=${direct.status} gw=${viaGw.status}`);
check(
  'HTML 内容逐字节一致',
  direct.sha === viaGw.sha,
  `direct=${direct.size}B/${direct.sha} gw=${viaGw.size}B/${viaGw.sha}`,
);

// ---------- 2. 静态资源（大 body / 分块传输）比对 ----------
const html = direct.body.toString('utf8');
// 提取页面里的脚本/样式引用
const assets = [...html.matchAll(/(?:src|href)="\.?\/?([^"]+\.(?:js|css))"/g)].map((m) => m[1]);
check('页面资源引用可解析', assets.length > 0, `found=${assets.length}: ${assets.slice(0, 3).join(', ')}`);

let bigAssetOk = 0;
let biggest = 0;
for (const a of assets.slice(0, 6)) {
  const path = `/${a}`;
  const d = await get(DSH_PORT, path, { cookie: dshCookie });
  const g = await get(GW_PORT, path, { cookie });
  if (d.status === 200 && d.sha === g.sha) {
    bigAssetOk += 1;
    biggest = Math.max(biggest, d.size);
  } else {
    console.log(`      asset mismatch: ${path} direct=${d.status}/${d.sha} gw=${g.status}/${g.sha}`);
  }
}
check(
  `静态资源逐字节一致（${bigAssetOk}/${Math.min(assets.length, 6)}，最大 ${(biggest / 1024).toFixed(1)}KB）`,
  bigAssetOk === Math.min(assets.length, 6),
  '',
);

// ---------- 3. 响应头比对（排除网关注入项） ----------
const hDirect = normalizeHeaders(direct.headers);
const hGw = normalizeHeaders(viaGw.headers);
check('响应头一致（除网关注入）', hDirect === hGw, `direct=${hDirect.slice(0, 100)}\n         gw=${hGw.slice(0, 100)}`);

// ---------- 4. 响应头确实带网关标注 ----------
check('网关注入 x-gateway-instance', viaGw.headers['x-gateway-instance'] !== undefined, `inst=${viaGw.headers['x-gateway-instance']}`);

console.log(`\n透传结论：${process.exitCode === 1 ? '有失败项' : '内容/头部透传逐字节一致'}`);
process.exit(process.exitCode ?? 0);
