/**
 * 图片访问代理核心 —— 两平台共用
 *
 * 请求：/v2/<path>  ->  GitHub Raw（边缘缓存）
 *
 * 例：/v2/261010-k7f2m.png
 *   -> https://raw.githubusercontent.com/<owner>/<repo>/images/261010-k7f2m.png
 *
 * 安全边界：只代理 lib/image-types.js 白名单里的图片类型，并强制回写 Content-Type、
 *   nosniff 与 sandbox CSP —— /v2/ 不是任意内容代理（见 image-types.js 的说明）。
 *
 * 平台差异全在这里用「能取到就用、取不到就兜底」的方式吸收，入口文件因此只剩两行：
 *   1. 路由文件名不同：Cloudflare 是 v2/[[vkey]].js，EdgeOne 是 v2/[[default]].js
 *      → params 的键名不同，这里两个都认，最后再退回从 pathname 剥离
 *   2. waitUntil 位置不同：Cloudflare 在 request.ctx，EdgeOne 在 context 顶层
 *      → 两处都探，都拿不到就同步 await
 *   3. EdgeOne 的 cache.match 在缓存过期时会抛 504（其特有行为），
 *      Cloudflare 不会 → 统一 try/catch，抛了就删键回源
 *   4. 缓存时长声明不同：Cloudflare 认 max-age，EdgeOne 认 s-maxage → 两个都写
 *
 * 说明：
 *   浏览器始终只与边缘节点通信，由函数回源 GitHub。
 *   因此访客所在网络能否直连 raw.githubusercontent.com 并不影响访问。
 *
 * 私有仓库支持：若配置了 GITHUB_TOKEN，回源时会携带认证头。
 *   注意：认证头只发给 raw.githubusercontent.com，不会发给 jsDelivr。
 * 可选：设置环境变量 IMG_CDN=jsdelivr 可改走 jsDelivr 分发。
 */

import { contentTypeOf, extOfPath } from './image-types.js';

// 缓存 1 年（图片内容不可变，路径即版本）
const CACHE_TTL = 31536000;

// 图片分支：必须与上传函数一致，固定值，不接受环境变量覆盖
const IMG_BRANCH_NAME = 'images';

// 回源时是否接受 Authorization：只对 GitHub Raw 生效
const RAW_ORIGIN = 'https://raw.githubusercontent.com';

const originUrl = (env, p) => {
  const { GITHUB_OWNER, GITHUB_REPO } = env || {};
  const base =
    env?.IMG_CDN === 'jsdelivr'
      ? `https://cdn.jsdelivr.net/gh/${GITHUB_OWNER}/${GITHUB_REPO}@${IMG_BRANCH_NAME}`
      : `${RAW_ORIGIN}/${GITHUB_OWNER}/${GITHUB_REPO}/${IMG_BRANCH_NAME}`;
  return `${base}/${p}`;
};

/**
 * 回写响应头。
 *
 * contentType 由路径扩展名查白名单得到，**覆盖**上游给的值：
 * 上游（GitHub Raw / jsDelivr）会按仓库里的文件名给 text/html 之类的类型，
 * 原样透传就等于让图床域名变成一个可执行页面（同源 XSS）。
 * nosniff + sandbox CSP 是第二层：即使类型判断被绕过，脚本也跑不起来。
 */
const withCacheHeaders = (res, contentType) => {
  const out = new Response(res.body, res);
  out.headers.set('Content-Type', contentType);
  out.headers.set('X-Content-Type-Options', 'nosniff');
  out.headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
  // 上游的编码/长度是按原始响应体算的，这里重写了头，丢给运行时自行决定
  out.headers.delete('Content-Encoding');
  out.headers.delete('Content-Length');
  // max-age 给 Cloudflare，s-maxage 给 EdgeOne；两边都不用 immutable
  // （EdgeOne 的 cache.put 不识别 immutable，会把响应判为不可缓存）
  out.headers.set('Cache-Control', `public, max-age=${CACHE_TTL}, s-maxage=${CACHE_TTL}`);
  out.headers.set('Timing-Allow-Origin', '*');
  return out;
};

/** 从路由参数或路径里取出图片路径 */
const pathOf = (params, url) => {
  const raw = params?.vkey ?? params?.default;
  const joined = Array.isArray(raw) ? raw.join('/') : typeof raw === 'string' ? raw : '';
  if (joined) return joined;
  // 兜底：两个平台注入 params 的键名若都变了，直接从 /v2/ 后面剥
  try {
    return decodeURIComponent(url.pathname.replace(/^\/v2\//, ''));
  } catch {
    return '';
  }
};

/**
 * 校验并编码路由路径。
 *
 * 拒绝：空段、`.` / `..`（会让 fetch 规范化到 images 分支之外，读到其他分支的文件）、
 * 含 `?` `#` `\` 或控制字符的段（`foo.js?x.png` 会被 fetch 当成查询串，
 * 实际取到的是 foo.js —— 按扩展名后缀判定白名单就被骗过去了）。
 * 通过后逐段 encodeURIComponent，避免任何字符被当成 URL 语法。
 */
const encodeSafePath = (p) => {
  if (typeof p !== 'string' || !p) return '';
  const segs = p.split('/');
  for (const s of segs) {
    if (!s || s === '.' || s === '..') return '';
    if (/[\\?#\x00-\x1f\x7f]/.test(s)) return '';
    if (/%2e|%2f|%5c/i.test(s)) return '';
  }
  return segs.map(encodeURIComponent).join('/');
};

/** 取 waitUntil：Cloudflare 在 request.ctx，EdgeOne 在 context 顶层 */
const waitUntilOf = (context) =>
  typeof context?.waitUntil === 'function'
    ? context.waitUntil.bind(context)
    : typeof context?.request?.ctx?.waitUntil === 'function'
      ? context.request.ctx.waitUntil.bind(context.request.ctx)
      : null;

export async function handleImageRequest(context, params) {
  const { request, env } = context;
  const url = new URL(request.url);

  const p = pathOf(params, url);
  const encodedPath = encodeSafePath(p);
  if (!encodedPath) return new Response('Not Found', { status: 404 });

  // 只代理白名单里的图片类型：.html / .svg 等一律 404
  // （images 分支里可能混进非图片文件，或有人直接往分支塞东西 —— 不能放行）
  const ext = extOfPath(p);
  const contentType = contentTypeOf(ext);
  if (!contentType) return new Response('Not Found', { status: 404 });

  const cache = caches.default;
  const key = new Request(url.toString(), { method: 'GET' });

  // 1) 命中边缘缓存直接返回
  //    EdgeOne 在缓存过期时会抛 504，需删掉该键后回源重建（Cloudflare 不抛，无副作用）
  let hit;
  try {
    hit = await cache.match(key);
  } catch {
    try {
      await cache.delete(key);
    } catch {
      /* 删除失败也继续回源 */
    }
    hit = undefined;
  }
  // 缓存命中也必须重新套上安全头：旧版本写入的缓存条目没有这些头，
  // 原样返回会让旧内容绕过新的内容类型与 CSP 保护。
  if (hit) return withCacheHeaders(hit, contentType);

  // 2) 回源（配置了 token 且回源目标是 GitHub Raw 时携带认证，用于读取私有仓库）
  const upstreamUrl = originUrl(env, encodedPath);
  const headers = { 'User-Agent': 'GH-ImgBed' };
  if (env?.GITHUB_TOKEN && upstreamUrl.startsWith(RAW_ORIGIN)) {
    headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  }

  const upstream = await fetch(upstreamUrl, { headers });

  // 3) 只缓存成功响应，404 / 报错不缓存，方便重试
  if (upstream.ok) {
    const res = withCacheHeaders(upstream, contentType);
    const copy = res.clone();
    const put = cache.put(
      key,
      new Response(copy.body, {
        status: copy.status,
        headers: Object.fromEntries(copy.headers)
      })
    );
    const waitUntil = waitUntilOf(context);
    if (waitUntil) {
      // 异步写缓存，不阻塞本次响应
      waitUntil(put);
    } else {
      await put; // 兜底：没有 waitUntil 就同步等，避免缓存静默丢失
    }
    return res;
  }

  return new Response(upstream.body, { status: upstream.status });
}
