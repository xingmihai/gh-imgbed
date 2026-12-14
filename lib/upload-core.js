/**
 * 图片上传核心 —— 两平台共用
 *
 * 这个文件是唯一的业务实现。`functions/upload.js`（Cloudflare Pages）
 * 与 `edge-functions/upload.js`（EdgeOne Pages）都只是几行入口，
 * 把平台差异（单文件上限、fetch 的超时写法）作为参数传进来。
 *
 * 为什么这样拆：此前两分支各存一份 340 行的副本，改一处要改两遍，
 * 已经漂移出注释被删、错误文案不一致等问题。现在平台差异只剩入口里的几个常量，
 * 业务逻辑不可能再对不上。
 *
 * 需要的环境变量（在各自平台的控制台配置，切勿写进代码）：
 *   GITHUB_TOKEN   —— 仅对目标仓库开放的 Contents: Read and write 细粒度令牌
 *   GITHUB_OWNER   —— 仓库所有者用户名
 *   GITHUB_REPO    —— 存图的仓库名
 *   GITHUB_PATH    —— 可选，留空则存仓库根目录（链接更短）
 *   TURNSTILE_SECRET / TURNSTILE_HOSTNAMES —— 可选，启用人机验证后必填后者
 *   IMG_CDN        —— 可选，设为 jsdelivr 时访问代理改走 jsDelivr（见 v2-core.js）
 *
 * 分支名固定为 images（IMG_BRANCH_NAME），不接受环境变量覆盖。
 *
 * 人机验证（可选）：配置 TURNSTILE_SECRET + TURNSTILE_HOSTNAMES 后启用。
 *   未配置时行为不变（完全放行），便于渐进式接入。
 */

import { contentTypeOf, ALLOWED_EXT_TEXT, extOfPath } from './image-types.js';

// 批次凭证有效期：一次人机验证后，允许本批后续上传在此时限内免验证
const PASS_TTL_MS = 10 * 60 * 1000;

// 图片存放分支：固定值，不允许通过环境变量自定义。
// 固定分支可避免误配导致图片与代码混入同一分支（会带来代码被读取的风险）。
const IMG_BRANCH_NAME = 'images';

/**
 * File -> base64 + git blob sha
 *
 * sha 用来识别「上一次 PUT 其实已经成功、但响应丢了」：内容相同就不再换名重试，
 * 否则会在仓库里留下一个重复文件。算不出来（运行时没有 SHA-1）时 sha 为 null。
 */
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** 纯 JS base64：btoa 不存在的运行时（部分边缘函数实现）用它兜底 */
const base64FromBytes = (bytes) => {
  let out = '';
  const len = bytes.length;
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      B64_ALPHABET[(n >> 18) & 63] +
      B64_ALPHABET[(n >> 12) & 63] +
      B64_ALPHABET[(n >> 6) & 63] +
      B64_ALPHABET[n & 63];
  }
  const rest = len - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += B64_ALPHABET[(n >> 18) & 63] + B64_ALPHABET[(n >> 12) & 63] + '==';
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out +=
      B64_ALPHABET[(n >> 18) & 63] +
      B64_ALPHABET[(n >> 12) & 63] +
      B64_ALPHABET[(n >> 6) & 63] +
      '=';
  }
  return out;
};

const toBase64 = (bytes) => {
  if (typeof btoa !== 'function') return base64FromBytes(bytes);
  try {
    // latin1 解码是一次原生调用，比逐块 fromCharCode + 字符串拼接快得多
    if (typeof TextDecoder === 'function') {
      try {
        const bin = new TextDecoder('latin1').decode(bytes);
        return btoa(bin);
      } catch (_) {
        /* 有的运行时没有 latin1 解码器，退回分块写法 */
      }
    }
    let out = '';
    const CHUNK = 0x8000; // 分块，避免 apply 参数过多爆栈
    for (let i = 0; i < bytes.length; i += CHUNK) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(out);
  } catch (_) {
    return base64FromBytes(bytes);
  }
};

/**
 * 文件 → base64。
 *
 * 只做这一件事：git blob sha 的计算挪到真的撞名（422）时才做。
 * 之前每次上传都要额外拼一个「文件大小 + 10 字节」的 buffer 并 await SHA-1，
 * 对 0.6MB 的图就是一次额外的内存拷贝 + 哈希；EdgeOne 边缘函数配额紧，
 * 这条热路径上的活越少越好。
 */
const encodeImage = async (file) => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return { base64: toBase64(bytes) };
};

/** 懒计算 git blob sha（仅 422 撞名核对时需要） */
const blobShaOf = async (file) => {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
    const buf = new Uint8Array(header.length + bytes.length);
    buf.set(header);
    buf.set(bytes, header.length);
    const digest = await crypto.subtle.digest('SHA-1', buf);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
};

/**
 * 权威客户端 IP：只认平台自己注入的请求头。
 *
 * X-Forwarded-For / X-Real-IP 可以由调用方任意填写（除非前置代理会覆盖）。
 * 拿它们绑定批次凭证的话，攻击者自己指定一个 IP 就能让凭证在任意客户端上重放 ——
 * 绑定等于没绑。取不到平台头时返回空串：凭证退化为只签 expiry，但不会被伪造值穿透。
 */
const trustedIp = (request) => {
  const h = request.headers;
  return h.get('CF-Connecting-IP') || h.get('EO-Client-IP') || '';
};

/** 宽松的 IP 探测，只用于 siteverify 的 remoteip 提示（可选参数） */
const clientIp = (request) => {
  const h = request.headers;
  return (
    trustedIp(request) ||
    h.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    h.get('X-Real-IP') ||
    ''
  );
};

// 跨域头：博客与图床不同子域时，浏览器需要它才允许页面 JS 读取上传响应
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
  });

/* ------------------------------------------------------------------
 * 人机验证（Cloudflare Turnstile）
 *
 * 为什么必须有 secret：token 是浏览器传来的，攻击者可以随手填一个假的。
 * 后端无法自己判断 token 真假，必须拿它去问 Cloudflare；secret 就是
 * 向 Cloudflare 证明「我是这个站点主人」的凭据，因此只能留在服务端。
 *
 * 为什么还要校验 hostname：任何人都能自己建一个 widget（域名填他自己的），
 * 通过挑战后把 token 提交给你的接口 —— Cloudflare 会如实回答 success=true，
 * 因为那确实是真的 token，只是不是为你签发的。所以必须比对 hostname。
 * ------------------------------------------------------------------ */

const hostnamesOf = (env) =>
  new Set(
    String(env?.TURNSTILE_HOSTNAMES ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
      .map((h) => h.split(':')[0]) // 去掉可能的端口
  );

/**
 * 调用官方 siteverify
 *
 * 返回结构化结果，便于区分各种失败原因（早期版本对「token 缺失」返回布尔 false，
 * 导致调用方取不到 error-codes，只能显示成含义不明的 unknown）。
 *
 * 超时处理是两平台唯一的真实差异：
 *   Cloudflare  —— 标准 AbortController，10 秒
 *   EdgeOne     —— 其 fetch 是自定义实现，signal 未列入文档；
 *                  改用原生 eo.timeoutSetting（默认连接超时仅 3s，跨境访问
 *                  challenges.cloudflare.com 太短，这里提到 15s/20s）
 */
const siteverify = async ({ token, secret, remoteip, platform }) => {
  // token 缺失 / 为空 / 超长：直接判定失败，附上长度帮助判断来源
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
    return {
      ok: false,
      reason: 'no-token',
      detail: token == null ? '(字段不存在)' : `(长度 ${token.length})`
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  let result;
  let raw = '';
  try {
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      // 必须转成字符串：EdgeOne 的自定义 fetch 收到 URLSearchParams 对象时
      // 会在运行时内部直接挂掉（平台返回 error code: 502），旧版能跑就是因为它是字符串
      body: new URLSearchParams({ secret, response: token, remoteip: remoteip || '' }).toString()
    };
    if (platform === 'edgeone') {
      // EdgeOne 专用超时设置；Cloudflare 的 fetch 不认这个字段，故不下发
      init.eo = {
        timeoutSetting: { connectTimeout: 15000, readTimeout: 20000, writeTimeout: 20000 }
      };
    } else {
      init.signal = controller.signal;
    }

    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', init);
    raw = await r.text();
    if (!r.ok) {
      return { ok: false, reason: 'http', detail: `${r.status} ${raw.slice(0, 80)}` };
    }
    result = JSON.parse(raw);
  } catch (e) {
    // 把平台抛的异常名原样带出来，便于区分「连不上」与「读超时」
    const name = e?.name ? `${e.name}: ` : '';
    const msg = String(e?.message || e || '未知异常').slice(0, 120);
    return {
      ok: false,
      reason: 'network',
      detail: raw ? `非 JSON 响应：${raw.slice(0, 80)}` : `${name}${msg}`
    };
  } finally {
    clearTimeout(timer);
  }
  return { ok: true, result };
};

// ---- 批次凭证：一次验证通过后签发，本批后续上传凭它免验证 ----
// 用 HMAC 签名代替服务端存储（边缘函数无状态），secret 兼任签名密钥。
// 这样攻击者仍须先通过一次真实的人机验证才能拿到凭证，防护不失效。

const b64url = (buf) => {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/**
 * 签发/校验批次凭证
 *
 * 签名覆盖 `expiry + 客户端 IP`：凭证只对拿到它的那个 IP 有效。
 * 之前只签 expiry，一张凭证在 10 分钟内等于「无限上传券」，
 * 转发给别人（或交给脚本）也一样能用。现在换 IP 即失效。
 *
 * IP 取自平台注入的可信请求头（CF-Connecting-IP / EO-Client-IP），
 * 取不到时退回空串 —— 等价于不绑 IP，但不会误伤。
 */
const hmac = async (secret, data) => {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return b64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
};

const signPass = async (secret, expiry, ip) => `${expiry}.${await hmac(secret, `${expiry}.${ip}`)}`;

/** 恒定时间比较，避免按比较耗时猜签名 */
const timingSafeEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

export const issuePass = (secret, ip) => signPass(secret, Date.now() + PASS_TTL_MS, ip || '');

export const validPass = async (secret, pass, ip) => {
  if (typeof pass !== 'string' || !pass) return false;
  const [exp, sig] = pass.split('.');
  const expNum = Number(exp);
  if (!exp || !sig || !Number.isFinite(expNum)) return false;
  if (expNum < Date.now()) return false; // 已过期

  // 当前格式：签名覆盖 expiry + 权威 IP
  const bound = `${expNum}.${await hmac(secret, `${expNum}.${ip || ''}`)}`;
  if (timingSafeEqual(bound, pass)) return true;

  // 过渡：部署前签发的旧格式只签 expiry，最多再活一个 TTL。
  // 不留这段的话，部署瞬间正在传的批次会被 403 打断。
  const legacy = `${expNum}.${await hmac(secret, String(expNum))}`;
  return timingSafeEqual(legacy, pass);
};

/* ---- 上传限流（best-effort，进程内） ----
 * 边缘函数无状态，节点之间不共享内存，所以这只是兜底：每个实例、每个 IP
 * 每分钟最多 RATE_MAX 次 POST，防止单个实例被同一来源打爆。
 * 真正的限流仍要在平台控制台配（见 DEPLOY.md 第八节）；代码里没有可用的计数存储。
 */
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 120;
const rateBuckets = new Map();

const rateAllowed = (ip) => {
  if (!ip) return true; // 拿不到权威 IP 时不做本地判断，交给平台层
  const now = Date.now();
  const bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.start >= RATE_WINDOW_MS) {
    rateBuckets.set(ip, { start: now, count: 1 });
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets) if (now - v.start >= RATE_WINDOW_MS) rateBuckets.delete(k);
    }
    return true;
  }
  bucket.count += 1;
  return bucket.count <= RATE_MAX;
};

/**
 * 验证配置是否真正可用。
 * 只配了 TURNSTILE_SECRET、没配 TURNSTILE_HOSTNAMES 时 POST 会 500，
 * 配置端点就不能报告「已启用」—— 否则前端会渲染一个永远过不去的挑战。
 */
const turnstileOf = (env) => {
  const secret = env?.TURNSTILE_SECRET || '';
  const allowed = hostnamesOf(env);
  const error = secret && !allowed.size
    ? '服务端已配置 TURNSTILE_SECRET，但 TURNSTILE_HOSTNAMES 为空'
    : '';
  return { secret, allowed, usable: !!secret && allowed.size > 0, error };
};

/** 读取仓库里某路径当前内容的 blob sha（判断重试是否其实已经写入成功） */
const remoteBlobSha = async (owner, repo, path, headers) => {
  try {
    const r = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=${IMG_BRANCH_NAME}`,
      { headers }
    );
    if (!r.ok) return '';
    const j = await r.json();
    return typeof j?.sha === 'string' ? j.sha : '';
  } catch {
    return '';
  }
};

/**
 * 生成平台入口所需的 onRequest 处理函数。
 *
 * @param {object} opts
 * @param {'cloudflare'|'edgeone'} opts.platform  平台标识，只影响 fetch 超时写法
 * @param {number} opts.maxBytes                  单文件上限（平台硬限制不同）
 */
export const createUploadHandler = ({ platform, maxBytes }) => {
  const maxMB = Math.round((maxBytes / 1024 / 1024) * 10) / 10;

  const handle = async ({ request, env }) => {
    // 预检请求
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    /**
     * GET = 运行时配置查询
     *
     * 前端不再硬编码「上限多少 MB」「要不要验证」，否则两个平台就必须各存一份
     * app.js（EdgeOne 1MB 硬限制 vs Cloudflare 20MB）。改由服务端下发，
     * 前端按最小上限取保守默认值。
     */
    if (request.method === 'GET') {
      const ts = turnstileOf(env);
      return json({
        success: true,
        data: {
          platform,
          maxBytes,
          maxMB,
          turnstile: ts.usable,
          // 配置不自洽时明确告诉前端（只配 secret 没配 hostnames）
          turnstileError: ts.error || null
        }
      });
    }

    if (request.method !== 'POST') {
      return json({ success: false, error: 'Method Not Allowed' }, 405);
    }

    const {
      GITHUB_TOKEN,
      GITHUB_OWNER,
      GITHUB_REPO,
      GITHUB_PATH = '' // 留空则直接存仓库根目录；想归到一个目录下就填目录名（不要带斜杠）
    } = env || {};

    if (!GITHUB_TOKEN || !GITHUB_OWNER || !GITHUB_REPO) {
      return json(
        { success: false, error: '服务端未配置 GITHUB_TOKEN / GITHUB_OWNER / GITHUB_REPO' },
        500
      );
    }

    // 限流放在 formData() 之前：解析 multipart 是最贵的一步
    const ip = trustedIp(request);
    if (!rateAllowed(ip)) {
      return json({ success: false, error: '上传过于频繁，请稍后再试' }, 429);
    }

    let form;
    try {
      form = await request.formData();
    } catch (_) {
      return json({ success: false, error: '请求体解析失败' }, 400);
    }

    // ---- 人机验证（配置了 TURNSTILE_SECRET + TURNSTILE_HOSTNAMES 才启用） ----
    const ts = turnstileOf(env);
    const turnstileSecret = ts.secret;
    let passIssued = '';
    // 验证通过后的所有响应都带 pass：文件被 413/415 拒掉也照样签发，
    // 否则前端会拿着已消耗的一次性 token 重试下一张，整批 403 中断
    const reply = (obj, status = 200) =>
      json(passIssued ? { ...obj, turnstile_pass: passIssued } : obj, status);

    if (turnstileSecret) {
      if (!ts.usable) {
        return json({ success: false, error: ts.error || '服务端未配置 TURNSTILE_HOSTNAMES' }, 500);
      }
      const allowed = ts.allowed;

      const pass = form.get('turnstile_pass');
      if (typeof pass === 'string' && pass) {
        // 本批次已验证过，凭 HMAC 凭证放行
        if (!(await validPass(turnstileSecret, pass, ip))) {
          return json({ success: false, error: '凭证无效或已过期，请重新完成验证' }, 403);
        }
      } else {
        // 首次：走官方 siteverify
        const v = await siteverify({
          token: form.get('cf-turnstile-response'),
          secret: turnstileSecret,
          remoteip: clientIp(request),
          platform
        });

        const fields = [...form.keys()].join(', ');

        // 前端没把 token 传上来
        if (v.reason === 'no-token') {
          return json(
            { success: false, error: `未收到验证凭据 ${v.detail}；收到的字段：${fields}` },
            403
          );
        }
        if (v.reason === 'http') {
          return json({ success: false, error: `验证服务返回异常：${v.detail}` }, 502);
        }
        if (v.reason === 'network') {
          return json({ success: false, error: `验证服务请求失败：${v.detail}` }, 502);
        }

        const result = v.result;

        // Cloudflare 判定失败：把官方 error-codes 原样返回，便于定位
        if (!result?.success) {
          const codes = Array.isArray(result?.['error-codes'])
            ? result['error-codes'].join(', ')
            : JSON.stringify(result).slice(0, 120);
          return json({ success: false, error: `人机验证未通过：${codes}` }, 403);
        }

        // 通过了，但不是为本站签发的（攻击者可用自己的 widget 拿到真 token）
        const hostname = String(result.hostname || '').toLowerCase();
        if (!allowed.has(hostname)) {
          return json(
            {
              success: false,
              error: `主机名不匹配：本站接受 ${[...allowed].join(', ')}，实际为 ${hostname || '(空)'}`
            },
            403
          );
        }
        // 签发凭证，本批后续上传免验证
        passIssued = await issuePass(turnstileSecret, ip);
      }
    }

    // 取文件
    const file = form.get('file');
    if (!file || typeof file === 'string') {
      return reply({ success: false, error: '缺少 file 字段' }, 400);
    }
    if (file.size > maxBytes) {
      return reply({ success: false, error: `文件超过 ${maxMB}MB 上限（${platform} 部署）` }, 413);
    }

    // 扩展名白名单：只收图片。这一道是防同源 XSS 的第一层（见 lib/image-types.js）
    const ext = extOfPath(file.name);
    if (!contentTypeOf(ext)) {
      return reply(
        {
          success: false,
          error: `不支持的图片类型：.${ext || '(无扩展名)'}，仅支持 ${ALLOWED_EXT_TEXT}`
        },
        415
      );
    }

    // 扁平文件名：日期前缀（yymmdd）+ 5 位随机，例：261009-mcm3x.png
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const yymmdd = `${String(d.getUTCFullYear()).slice(2)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
    const randN = () => Math.random().toString(36).slice(2, 7).padEnd(5, '0');
    const toPath = (n) => (GITHUB_PATH ? `${GITHUB_PATH}/${n}` : n);

    const { base64: content } = await encodeImage(file);
    const headers = {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'GH-ImgBed-Uploader'
    };

    // 5 位随机的空间约 6000 万，撞名概率极低；
    // 仍保留重试：撞名（GitHub 返回 422）时换一个名字重来，最多 6 次。
    //
    // 422 有两种含义：真撞名，或「上一次 PUT 其实成功了、只是响应丢了」
    // （5xx/429 重试时会出现）。后者要先核对内容相同再当成功，
    // 否则会换个名字再写一遍，仓库里留下一个孤儿重复文件。
    let storedSha = '';
    let lastStatus = 502;
    let lastMessage = 'GitHub 写入失败';
    let name = '';
    let path = '';
    let res;
    let text = '';

    for (let i = 0; i < 6 && !storedSha; i++) {
      name = `${yymmdd}-${randN()}.${ext}`;
      path = toPath(name);
      const api = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${path}`;
      const payload = JSON.stringify({ message: `upload: ${name}`, content, branch: IMG_BRANCH_NAME });

      for (let attempt = 0; attempt < 3; attempt++) {
        // EdgeOne 的 fetch 默认连接超时只有 3s；跨境到 api.github.com 时
        // 容易在连接阶段就被判超时，给生成大 base64 body 的 PUT 放宽
        const putInit = { method: 'PUT', headers, body: payload };
        if (platform === 'edgeone') {
          putInit.eo = {
            timeoutSetting: { connectTimeout: 15000, readTimeout: 20000, writeTimeout: 20000 }
          };
        }
        res = await fetch(api, putInit);
        text = await res.text();
        if (res.status !== 429 && res.status < 500) break;
        await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt)));
      }

      let probe;
      try {
        probe = JSON.parse(text);
      } catch (_) {
        probe = {};
      }
      lastStatus = res?.status ?? 502;
      lastMessage = probe.message || lastMessage;

      if (res.ok && probe.content?.sha) {
        storedSha = probe.content.sha;
        break;
      }

      if (res.status === 422 && /sha/i.test(probe.message || '')) {
        // 内容相同 → 上一次其实成功了，直接用它的 sha
        const blobSha = await blobShaOf(file);
        if (blobSha) {
          const existing = await remoteBlobSha(GITHUB_OWNER, GITHUB_REPO, path, headers);
          if (existing && existing === blobSha) {
            storedSha = existing;
            break;
          }
        }
        continue; // 真撞名，换名重试
      }
      break;
    }

    if (!storedSha) {
      return reply({ success: false, status: lastStatus, error: lastMessage }, 502);
    }

    // 基于请求域名拼接，pages.dev / 预览域名 / 自定义域名自动适配
    const selfOrigin = new URL(request.url).origin;
    const rawUrl = `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${IMG_BRANCH_NAME}/${path}`;

    return reply({
      success: true,
      status: 200,
      data: {
        id: name,
        // 走自建代理：链接与后端解耦，换存储不用改老链接
        link: `${selfOrigin}/v2/${path}`,
        raw: rawUrl,
        path,
        sha: storedSha, // 删除 / 更新文件时要用，务必留存
        // 本批次凭证（仅首次验证后返回），前端带上它可免后续验证
        ...(passIssued ? { turnstile_pass: passIssued } : {}),
        _vh_filename: file.name
      }
    });
  };

  // 兜底：EdgeOne 在函数抛异常时直接回一个 HTML 502，前端只能显示
  // 「服务端返回 HTTP 502」，什么线索都没有。这里把异常转成 JSON 回给前端。
  return async function onRequest(ctx) {
    try {
      return await handle(ctx);
    } catch (e) {
      const message = e && e.message ? String(e.message) : String(e);
      return json(
        {
          success: false,
          error: `服务端异常：${message}`,
          detail: String((e && e.stack) || '').slice(0, 300)
        },
        500
      );
    }
  };
};
