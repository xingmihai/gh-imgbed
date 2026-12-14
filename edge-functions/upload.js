/**
 * EdgeOne Pages Edge Functions 入口 —— /upload
 *
 * 业务逻辑全部在 lib/upload-core.js（与 Cloudflare 版共用）。
 * 本文件只声明平台差异：函数目录不同、单文件上限不同。
 *
 * 上限按 0.6MB 卡。
 *
 * 为什么不是入站限制的 1MB：EdgeOne 边缘函数还有 CPU / 执行时长配额，
 * 0.9MB 原图要经历 multipart 解析 → base64（+33%）→ 1.2MB JSON 出站 PUT，
 * 实测这条链路会被平台掐断，前面的 Cloudflare 代理把它变成「502 Bad gateway」。
 * 28KB / 170KB 的图都能成功，只有接近上限的大图挂，所以把值降下来。
 */
import { createUploadHandler } from '../lib/upload-core.js';

export const onRequest = createUploadHandler({
  platform: 'edgeone',
  maxBytes: Math.floor(0.6 * 1024 * 1024)
});
