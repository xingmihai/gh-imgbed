/**
 * Cloudflare Pages Functions 入口 —— /v2/<path>
 *
 * 业务逻辑全部在 lib/v2-core.js（与 EdgeOne 版共用）。
 * 路由文件名 `[[vkey]]` 是 Cloudflare 的多级通配写法，不能改。
 */
import { handleImageRequest } from '../../lib/v2-core.js';

export async function onRequestGet(context) {
  return handleImageRequest(context, context.params);
}
