/**
 * EdgeOne Pages Edge Functions 入口 —— /v2/<path>
 *
 * 业务逻辑全部在 lib/v2-core.js（与 Cloudflare 版共用）。
 * 路由文件名 `[[default]]` 是 EdgeOne 的多级通配写法，不能改
 * （Cloudflare 的同位置文件是 `[[vkey]].js`）。
 */
import { handleImageRequest } from '../../lib/v2-core.js';

export async function onRequestGet(context) {
  return handleImageRequest(context, context.params);
}
