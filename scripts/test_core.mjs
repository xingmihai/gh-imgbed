// 行为测试：直接调用 lib/ 里的核心逻辑（Node 20 自带 Request/Response/FormData/File/crypto）
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const { createUploadHandler } = await import(`file://${repo}/lib/upload-core.js`);
const { handleImageRequest } = await import(`file://${repo}/lib/v2-core.js`);

const results = [];
const check = (name, cond, extra = '') => {
  results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

/* ---------- upload: GET /upload 运行时配置 ---------- */
const eo = createUploadHandler({ platform: 'edgeone', maxBytes: Math.floor(0.9 * 1024 * 1024) });
const cf = createUploadHandler({ platform: 'cloudflare', maxBytes: 20 * 1024 * 1024 });

let r = await eo({ request: new Request('https://img.test/upload'), env: {} });
let j = await r.json();
check('GET /upload (edgeone) 返回配置', r.status === 200 && j.data?.platform === 'edgeone', JSON.stringify(j.data));
check('edgeone maxMB = 0.9', j.data?.maxMB === 0.9, String(j.data?.maxMB));
check('未配 secret 时 turnstile=false', j.data?.turnstile === false);

r = await cf({ request: new Request('https://img.test/upload'), env: { TURNSTILE_SECRET: 'x' } });
j = await r.json();
check('cloudflare maxMB = 20', j.data?.maxMB === 20, String(j.data?.maxMB));
check('配了 secret 时 turnstile=true', j.data?.turnstile === true);
check('CORS 头存在', r.headers.get('access-control-allow-origin') === '*');

/* ---------- upload: 方法与错配 ---------- */
r = await eo({ request: new Request('https://img.test/upload', { method: 'PUT' }), env: {} });
check('PUT -> 405', r.status === 405);

r = await eo({ request: new Request('https://img.test/upload', { method: 'POST', body: new FormData() }), env: {} });
check('缺环境变量 -> 500', r.status === 500, String(r.status));

r = await eo({
  request: new Request('https://img.test/upload', { method: 'POST', body: new FormData() }),
  env: { GITHUB_TOKEN: 't', GITHUB_OWNER: 'o', GITHUB_REPO: 'r' }
});
check('缺 file 字段 -> 400', r.status === 400, String(r.status));

/* ---------- upload: 单文件上限按平台生效 ---------- */
const big = new Uint8Array(1024 * 1024); // 1MB
const fd = new FormData();
fd.append('file', new File([big], 'big.png', { type: 'image/png' }));
r = await eo({
  request: new Request('https://img.test/upload', { method: 'POST', body: fd }),
  env: { GITHUB_TOKEN: 't', GITHUB_OWNER: 'o', GITHUB_REPO: 'r' }
});
j = await r.json();
check('edgeone 1MB 文件 -> 413', r.status === 413, j.error);

/* ---------- v2: 缓存头、路径解析、token 不外发 ---------- */
globalThis.caches = {
  default: { match: async () => undefined, put: async () => {}, delete: async () => {} }
};
let seen = null;
globalThis.fetch = async (url, init) => {
  seen = { url: String(url), auth: init?.headers?.Authorization || null };
  return new Response('IMG', { status: 200, headers: { 'Content-Type': 'image/png' } });
};

r = await handleImageRequest(
  { request: new Request('https://img.test/v2/a/b.png'), env: { GITHUB_OWNER: 'o', GITHUB_REPO: 'r', GITHUB_TOKEN: 'sekret' }, waitUntil: () => {} },
  { default: ['a', 'b.png'] }
);
const cc = r.headers.get('cache-control') || '';
check('v2 200', r.status === 200, String(r.status));
check('v2 同时给 max-age 与 s-maxage', /max-age=31536000/.test(cc) && /s-maxage=31536000/.test(cc), cc);
check('v2 多段路径拼接', seen?.url.endsWith('/images/a/b.png'), seen?.url);
check('回源 raw 时带 token', seen?.auth === 'Bearer sekret');

// 走 jsDelivr 时不得外发 token
await handleImageRequest(
  { request: new Request('https://img.test/v2/a.png'), env: { GITHUB_OWNER: 'o', GITHUB_REPO: 'r', GITHUB_TOKEN: 'sekret', IMG_CDN: 'jsdelivr' }, waitUntil: () => {} },
  { default: 'a.png' }
);
check('IMG_CDN=jsdelivr 时不带 token', seen?.auth === null, String(seen?.auth));
check('jsdelivr 回源地址正确', seen?.url.includes('cdn.jsdelivr.net/gh/o/r@images/a.png'), seen?.url);

// params 键名兜底：既没有 vkey 也没有 default 时从 pathname 剥
r = await handleImageRequest(
  { request: new Request('https://img.test/v2/fallback.png'), env: { GITHUB_OWNER: 'o', GITHUB_REPO: 'r' }, waitUntil: () => {} },
  {}
);
check('params 缺失时按 pathname 兜底', seen?.url.endsWith('/images/fallback.png'), seen?.url);

console.log(results.join('\n'));
console.log(`\n${results.filter((x) => x.startsWith('PASS')).length}/${results.length} passed`);
process.exit(results.some((x) => x.startsWith('FAIL')) ? 1 : 0);
