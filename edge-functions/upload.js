/**
 * EdgeOne Pages Edge Functions 入口 —— /upload
 *
 * 业务逻辑全部在 lib/upload-core.js（与 Cloudflare 版共用）。
 * 本文件只声明平台差异：函数目录不同、单文件上限不同。
 *
 * EdgeOne 的请求体硬限制是 1MB，这里留出 multipart 边界与验证字段的开销按 0.9MB 卡。
 * 注意：1MB 只作用于「浏览器 → EdgeOne」的入站请求，
 * 函数出站 PUT 到 api.github.com（携带 base64）不受此限制。
 *
 * 曾因为大图上传 502 把这里降到 0.6MB，后来定位 502 是 siteverify 的
 * URLSearchParams 请求体让 EdgeOne 自定义 fetch 崩溃，与文件大小无关，已改回。
 */
import { createUploadHandler } from '../lib/upload-core.js';

export const onRequest = createUploadHandler({
  platform: 'edgeone',
  maxBytes: Math.floor(0.9 * 1024 * 1024)
});
