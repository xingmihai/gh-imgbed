/**
 * 允许的图片类型白名单 —— 上传端与访问代理共用。
 *
 * 为什么要白名单：
 *   `/v2/` 是个转发代理，最初把上游 `Content-Type` 原样透传、上传端也只校验大小。
 *   于是任何人都能 POST 一个 `.html` 到 `/upload`，再在 `/v2/xxx.html` 访问它 ——
 *   浏览器会在图床自己的域名下渲染并执行其中的脚本（同源 XSS），
 *   能读同一 origin 的 localStorage（存着全部上传历史与 sha），也能仿造上传页。
 *   走 jsDelivr 时 `.svg` 同理（`image/svg+xml` 可内嵌脚本）。
 *
 * 因此两边都要卡：
 *   - 上传端：只接受这里的扩展名（否则 415），恶意内容连仓库都进不去
 *   - 访问端：按扩展名**强制**覆盖 Content-Type（不信任上游），并加 nosniff + sandbox CSP
 *     —— 即使有人绕过上传端直接往 images 分支塞了文件，也执行不了
 *
 * 注意：这里不包含 svg（可执行脚本的图片格式），也不包含 ico（意义不大）。
 */
export const IMAGE_TYPES = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp'
});

/**
 * 安全地查类型：只认自有属性。
 * 直接用 IMAGE_TYPES[ext] 会让 `constructor` / `toString` 这类继承属性名
 * 通过检查（拿到 Function），于是非图片扩展名也能上传/被代理。
 */
export const contentTypeOf = (ext) =>
  typeof ext === 'string' && Object.prototype.hasOwnProperty.call(IMAGE_TYPES, ext)
    ? IMAGE_TYPES[ext]
    : '';

/** 给错误提示看的可读列表（也是上传端接受的扩展名集合） */
export const ALLOWED_EXT_TEXT = Object.keys(IMAGE_TYPES).join(' / ');

/** 从路径里取扩展名（小写，无扩展名返回空串） */
export const extOfPath = (p = '') => {
  const base = String(p).split('/').pop() || '';
  const i = base.lastIndexOf('.');
  return i < 0 ? '' : base.slice(i + 1).toLowerCase();
};
