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

import { IMAGE_TYPES, ALLOWED_EXT_TEXT, extOfPath } from './image-types.js';

// 批次凭证有效期：一次人机验证后，允许本批后续上传在此时限内免验证
const PASS_TTL_MS = 10 * 60 * 1000;

// 图片存放分支：固定值，不允许通过环境变量自定义。
// 固定分支可避免误配导致图片与代码混入同一分支（会带来代码被读取的风险）。
const IMG_BRANCH_NAME = 'images';

// File -> base64
const toBase64 = async (file) => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let out = '';
  const CHUNK = 0x8000; // 分块，避免 apply 参数过多爆栈
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(out);
};

/**
 * 客户端 IP：两平台的来源头不同，按优先级探测。
 * siteverify 的 remoteip 是可选参数，取不到留空不影响校验结果。
 */
const clientIp = (request) => {
  const h = request.headers;
  return (
    h.get('CF-Connecting-IP') ||
    h.get('EO-Client-IP') ||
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
      body: new URLSearchParams({ secret, response: token, remoteip: remoteip || '' })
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
const signPass = async (secret, expiry, ip) => {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const payload = `${expiry}.${ip}`;
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return `${expiry}.${b64url(sig)}`;
};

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
  const expected = await signPass(secret, expNum, ip || '');
  return timingSafeEqual(expected, pass);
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

  return async function onRequest({ request, env }) {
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
      return json({
        success: true,
        data: {
          platform,
          maxBytes,
          maxMB,
          turnstile: !!env?.TURNSTILE_SECRET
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

    let form;
    try {
      form = await request.formData();
    } catch (_) {
      return json({ success: false, error: '请求体解析失败' }, 400);
    }

    // 客户端 IP：批次凭证绑定它，siteverify 也用它
    const ip = clientIp(request);

    // ---- 人机验证（配置了 TURNSTILE_SECRET 才启用） ----
    const turnstileSecret = env?.TURNSTILE_SECRET;
    let passIssued = '';
    if (turnstileSecret) {
      const allowed = hostnamesOf(env);
      if (allowed.size === 0) {
        return json({ success: false, error: '服务端未配置 TURNSTILE_HOSTNAMES' }, 500);
      }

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
          remoteip: ip,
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
      return json({ success: false, error: '缺少 file 字段' }, 400);
    }
    if (file.size > maxBytes) {
      return json({ success: false, error: `文件超过 ${maxMB}MB 上限（${platform} 部署）` }, 413);
    }

    // 扩展名白名单：只收图片。这一道是防同源 XSS 的第一层（见 lib/image-types.js）
    const ext = extOfPath(file.name);
    if (!IMAGE_TYPES[ext]) {
      return json(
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

    const content = await toBase64(file);
    const headers = {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'GH-ImgBed-Uploader'
    };

    // 5 位随机的空间约 6000 万，撞名概率极低；
    // 仍保留重试：撞名（GitHub 返回 422）时换一个名字重来，最多 6 次。
    let res;
    let text = '';
    let name = '';
    let path = '';
    for (let i = 0; i < 6; i++) {
      name = `${yymmdd}-${randN()}.${ext}`;
      path = toPath(name);
      const api = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${path}`;
      const payload = JSON.stringify({ message: `upload: ${name}`, content, branch: IMG_BRANCH_NAME });

      for (let attempt = 0; attempt < 3; attempt++) {
        res = await fetch(api, { method: 'PUT', headers, body: payload });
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
      // 撞名：GitHub 会要求提供 sha，此时换名字重试
      if (res.status === 422 && /sha/i.test(probe.message || '')) continue;
      break;
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      data = {};
    }

    if (!res.ok || !data.content) {
      return json(
        { success: false, status: res.status, error: data.message || 'GitHub 写入失败' },
        502
      );
    }

    // 基于请求域名拼接，pages.dev / 预览域名 / 自定义域名自动适配
    const selfOrigin = new URL(request.url).origin;
    const rawUrl = `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${IMG_BRANCH_NAME}/${path}`;

    return json({
      success: true,
      status: 200,
      data: {
        id: name,
        // 走自建代理：链接与后端解耦，换存储不用改老链接
        link: `${selfOrigin}/v2/${path}`,
        raw: rawUrl,
        path,
        sha: data.content.sha, // 删除 / 更新文件时要用，务必留存
        // 本批次凭证（仅首次验证后返回），前端带上它可免后续验证
        ...(passIssued ? { turnstile_pass: passIssued } : {}),
        _vh_filename: file.name
      }
    });
  };
};
