/**
 * Cloudflare Pages Functions 入口 —— /upload
 *
 * 业务逻辑全部在 lib/upload-core.js（与 EdgeOne 版共用）。
 * 本文件只声明平台差异：函数目录不同、单文件上限不同。
 *
 * Cloudflare 侧上限 20MB；实际生效值由 GET /upload 下发给前端。
 */
import { createUploadHandler } from '../lib/upload-core.js';

export const onRequest = createUploadHandler({
  platform: 'cloudflare',
  maxBytes: 20 * 1024 * 1024
});
