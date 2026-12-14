// 行为测试：直接调用 lib/ 里的核心逻辑（Node 20 自带 Request/Response/FormData/File/crypto）
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHmac, createHash } from 'node:crypto';
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const { createUploadHandler, issuePass, validPass } = await import(`file://${repo}/lib/upload-core.js`);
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

r = await cf({ request: new Request('https://img.test/upload'), env: { TURNSTILE_SECRET: 'x', TURNSTILE_HOSTNAMES: 'img.test' } });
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

/* ---------- 安全：上传扩展名白名单 ---------- */
const baseEnv = { GITHUB_TOKEN: 't', GITHUB_OWNER: 'o', GITHUB_REPO: 'r' };
for (const name of ['evil.html', 'evil.svg', 'evil.js', 'noext']) {
  const f1 = new FormData();
  f1.append('file', new File([new Uint8Array([1, 2, 3])], name, { type: 'text/html' }));
  r = await eo({ request: new Request('https://img.test/upload', { method: 'POST', body: f1 }), env: baseEnv });
  check(`${name} 被 415 拒绝`, r.status === 415, String(r.status));
}

/* ---------- 安全：批次凭证绑定 IP ---------- */
const secret = 'test-secret';
const pass = await issuePass(secret, '1.2.3.4');
check('凭证同 IP 有效', await validPass(secret, pass, '1.2.3.4'));
check('凭证换 IP 失效', !(await validPass(secret, pass, '5.6.7.8')));
check('凭证换 secret 失效', !(await validPass('other', pass, '1.2.3.4')));
const tampered = pass.slice(0, -1) + (pass.endsWith('A') ? 'B' : 'A');
check('被篡改的凭证失效', !(await validPass(secret, tampered, '1.2.3.4')));

/* ---------- 安全：/v2/ 只放行白名单类型 ---------- */
for (const name of ['x.html', 'x.svg', 'x.js']) {
  seen = null;
  r = await handleImageRequest(
    { request: new Request(`https://img.test/v2/${name}`), env: {}, waitUntil: () => {} },
    { default: name }
  );
  check(`/v2/${name} -> 404 且不回源`, r.status === 404 && seen === null, `status=${r.status}`);
}

// 上游谎称 text/html，也必须被强制改写成 image/png
let putKey = null;
globalThis.caches = { default: { match: async () => undefined, put: async (k) => { putKey = k.url; }, delete: async () => {} } };
globalThis.fetch = async () =>
  new Response('IMG', {
    status: 200,
    headers: {
      'Content-Type': 'text/html',
      'Content-Encoding': 'gzip',
      'Content-Length': '3',
      'Via': '1.1 varnish',
      'Expires': 'Thu, 01 Jan 1970 00:00:00 GMT'
    }
  });
r = await handleImageRequest(
  { request: new Request('https://img.test/v2/a.png'), env: { GITHUB_OWNER: 'o', GITHUB_REPO: 'r' }, waitUntil: () => {} },
  { default: 'a.png' }
);
check('Content-Type 被强制为 image/png', r.headers.get('content-type') === 'image/png', r.headers.get('content-type'));
check('带 nosniff', r.headers.get('x-content-type-options') === 'nosniff');
check('带 sandbox CSP', (r.headers.get('content-security-policy') || '').includes('sandbox'));
check('不带上游 Content-Encoding', !r.headers.get('content-encoding'));
check('长度按实际字节数回写', r.headers.get('content-length') === '3', r.headers.get('content-length'));
check('上游噪音头不透传', !r.headers.get('via') && !r.headers.get('expires'));
check('缓存键带版本号', (putKey || '').includes('__cv=2'), putKey);

// 缓存命中：条目里记了长度就沿用它
globalThis.caches = {
  default: {
    match: async () => new Response('OLD', { status: 200, headers: { 'Content-Type': 'text/html', 'Content-Length': '3' } }),
    put: async () => {},
    delete: async () => {}
  }
};
r = await handleImageRequest(
  { request: new Request('https://img.test/v2/old.png'), env: {}, waitUntil: () => {} },
  { default: 'old.png' }
);
check('缓存命中沿用已记长度', r.headers.get('content-length') === '3', r.headers.get('content-length'));

// 缓存命中但没有长度（老条目）：重新称重，避免退化成 chunked
globalThis.caches = {
  default: { match: async () => new Response('OLD', { status: 200, headers: { 'Content-Type': 'text/html' } }), put: async () => {}, delete: async () => {} }
};
r = await handleImageRequest(
  { request: new Request('https://img.test/v2/old2.png'), env: {}, waitUntil: () => {} },
  { default: 'old2.png' }
);
check('缓存命中无长度时重新称重', r.headers.get('content-length') === '3', r.headers.get('content-length'));


/* ---------- 评审修复：路径穿越 / 查询串绕过 / 继承属性 ---------- */
const denyPaths = ['../main/secret.png', 'a/../../b.png', 'foo.js?x.png', '.', 'x.svg', 'x.constructor'];
for (const bad of denyPaths) {
  let fetched = false;
  globalThis.fetch = async () => { fetched = true; return new Response('x'); };
  globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => {} } };
  const parts = bad.split('/');
  const pr = await handleImageRequest(
    { request: new Request('https://img.test/v2/x'), env: { GITHUB_OWNER: 'o', GITHUB_REPO: 'r' }, waitUntil: () => {} },
    { default: parts.length === 1 ? parts[0] : parts }
  );
  check(`拒绝路径 ${bad}`, pr.status === 404 && !fetched, `status=${pr.status}`);
}

/* ---------- 评审修复：缓存命中也要套安全头 ---------- */
globalThis.caches = {
  default: {
    match: async () => new Response('OLD', { status: 200, headers: { 'Content-Type': 'text/html', 'X-Content-Type-Options': '' } }),
    put: async () => {},
    delete: async () => {}
  }
};
r = await handleImageRequest(
  { request: new Request('https://img.test/v2/old.png'), env: {}, waitUntil: () => {} },
  { default: 'old.png' }
);
check('缓存命中被强制 image/png', r.headers.get('content-type') === 'image/png', r.headers.get('content-type'));
check('缓存命中带 nosniff', r.headers.get('x-content-type-options') === 'nosniff');
check('缓存命中带 sandbox CSP', (r.headers.get('content-security-policy') || '').includes('sandbox'));

/* ---------- 评审修复：旧格式凭证在有效期内仍接受 ---------- */
{
  const exp = Date.now() + 60000;
  const sig = createHmac('sha256', secret).update(String(exp)).digest('base64url');
  check('旧格式凭证仍被接受', await validPass(secret, `${exp}.${sig}`, '9.9.9.9'));
}

/* ---------- 评审修复：扩展名继承属性不可绕过 ---------- */
{
  const f = new FormData();
  f.append('file', new File([new Uint8Array([1])], 'x.constructor', { type: 'text/html' }));
  r = await eo({ request: new Request('https://img.test/upload', { method: 'POST', body: f, headers: { 'CF-Connecting-IP': '10.0.0.1' } }), env: baseEnv });
  check('x.constructor 被 415 拒绝', r.status === 415, String(r.status));
}

/* ---------- 评审修复：进程内限流 ---------- */
{
  const ip = '10.9.9.9';
  let firstBlocked = 0;
  for (let i = 1; i <= 121; i++) {
    const empty = new FormData();
    const rr = await eo({
      request: new Request('https://img.test/upload', { method: 'POST', body: empty, headers: { 'CF-Connecting-IP': ip } }),
      env: baseEnv
    });
    if (rr.status === 429) { firstBlocked = i; break; }
  }
  check('同一 IP 第 121 次 POST 被 429', firstBlocked === 121, String(firstBlocked));
}

/* ---------- 评审修复：重复 PUT 按内容识别，不换名 ---------- */
{
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const blobSha = createHash('sha1').update(Buffer.concat([
    Buffer.from(`blob ${bytes.length}\0`), Buffer.from(bytes)
  ])).digest('hex');
  let puts = 0;
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'PUT') {
      puts++;
      return new Response(JSON.stringify({ message: 'sha 已存在' }), { status: 422 });
    }
    return new Response(JSON.stringify({ sha: blobSha }), { status: 200 });
  };
  const f = new FormData();
  f.append('file', new File([bytes], 'dup.png', { type: 'image/png' }));
  r = await eo({
    request: new Request('https://img.test/upload', { method: 'POST', body: f, headers: { 'CF-Connecting-IP': '10.0.0.7' } }),
    env: baseEnv
  });
  const jj = await r.json();
  check('内容已存在时按成功返回原 sha', r.status === 200 && jj.data?.sha === blobSha, `${r.status} puts=${puts}`);
  check('没有换名重写', puts === 1, String(puts));
}

/* ---------- 评审修复：只配 secret 没配 hostnames ---------- */
{
  r = await eo({
    request: new Request('https://img.test/upload'),
    env: { TURNSTILE_SECRET: 'only-secret' }
  });
  const jj = await r.json();
  check('配置错误时 turnstile=false', jj.data?.turnstile === false);
  check('配置错误被明确报告', typeof jj.data?.turnstileError === 'string' && jj.data.turnstileError.length > 0, jj.data?.turnstileError);
}

console.log(results.join('\n'));
console.log(`\n${results.filter((x) => x.startsWith('PASS')).length}/${results.length} passed`);
process.exit(results.some((x) => x.startsWith('FAIL')) ? 1 : 0);
