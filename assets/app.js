/**
 * GH图床 —— 前端逻辑（纯静态 + mdui）
 *
 * 依赖：
 *   mdui       https://cdn.jsdelivr.net/npm/mdui@2/mdui.esm.js
 *   qrcode     仅在使用二维码时动态加载，不拖慢首屏
 */

import { snackbar, setTheme, getTheme } from 'https://cdn.jsdelivr.net/npm/mdui@2/mdui.esm.js';

// ---------- 配置 ----------
const STORAGE_KEY = 'zychUpImageList';
const uploadAPI = `${location.origin}/upload`;

/**
 * 服务端下发的运行时配置（GET /upload）
 *
 * 不再硬编码「上限多少 MB」「要不要人机验证」：Cloudflare 20MB 与 EdgeOne 0.9MB
 * 共用同一份前端，写死任何一边都会在另一边出错。
 * 拿不到配置时按最保守的假设继续（0.9MB、需要验证），宁可多拦不可误放。
 */
const runtime = {
  // 拿不到服务端配置时的保守值：按 EdgeOne 的上限（见 edge-functions/upload.js）取
  maxSizeMB: 0.9,
  turnstile: true,
  turnstileError: ''
};

/**
 * 拿到配置之前不允许上传：否则会拿默认的 0.9MB / 需要验证去判断，
 * 在 Cloudflare 上会误杀大文件、在服务端没开验证时会卡在未渲染的 widget 上。
 * fetch 自带 4 秒超时，页面不会一直等。
 */
let runtimeReadyResolve;
const runtimeReady = new Promise((r) => (runtimeReadyResolve = r));
let uiReadyResolve;
const uiReady = new Promise((r) => (uiReadyResolve = r));

const loadRuntime = async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(uploadAPI, { method: 'GET', signal: controller.signal });
    const data = JSON.parse(await res.text());
    const d = data?.data;
    if (d && typeof d === 'object') {
      if (Number.isFinite(d.maxMB) && d.maxMB > 0) runtime.maxSizeMB = d.maxMB;
      runtime.turnstile = !!d.turnstile;
      runtime.turnstileError = d.turnstileError || '';
    }
  } catch {
    /* 配置拿不到就按保守默认继续 */
  } finally {
    clearTimeout(timer);
    runtimeReadyResolve();
  }
};

let qrcodeLib = null;
const loadQrcode = async () => {
  if (!qrcodeLib) {
    qrcodeLib = await import('https://cdn.jsdelivr.net/npm/qrcode@1.5.4/+esm');
  }
  return qrcodeLib;
};

// ---------- 状态 ----------
/** @type {Array<{name:string,link:string,sha:string,status:string,error?:string}>} */
let fileList = [];

// 从 localStorage 恢复历史。
// 只存远端 link，不使用 blob: URL —— 它只在当前页面生命周期内有效，刷新即失效。
try {
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
  fileList = (Array.isArray(saved) ? saved : []).filter(
    (i) => i && typeof i.link === 'string' && i.link
  );
} catch {
  fileList = [];
}

// ---------- DOM ----------
const $ = (s) => document.querySelector(s);
const dropZone = $('#dropZone');
const fileInput = $('#fileInput');
const toolbar = $('#toolbar');
const resultList = $('#resultList');
const snackbarEl = $('#snackbar');

const notify = (msg) => {
  snackbarEl.textContent = msg;
  snackbarEl.open = true;
};

const persist = () => {
  try {
    // 只保留必要字段（不使用 blob URL，刷新后必然失效）
    const data = fileList
      .filter((i) => i.status === 'success' && i.link)
      .map(({ name, link, sha, status }) => ({ name, link, sha, status }));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    /* 存储不可用（隐私模式等）则忽略 */
  }
};

// ---------- 文件处理 ----------
// webp 转 png（部分场景下的兼容性处理）
const toPngIfWebp = (file) =>
  new Promise((resolve) => {
    if (!/^image\/webp$/i.test(file.type)) return resolve(file);
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      canvas.getContext('2d').drawImage(img, 0, 0);
      canvas.toBlob((blob) => {
        URL.revokeObjectURL(url);
        resolve(
          blob
            ? new File([blob], file.name.replace(/\.webp$/i, '.png'), { type: 'image/png' })
            : file
        );
      }, 'image/png');
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(file);
    };
    img.src = url;
  });

/**
 * 把超过上限的图片压到上限内。
 *
 * EdgeOne 部署的请求体上限约 1MB，服务端按 0.9MB 限流；而手机照片动辄 3–8MB，
 * 直接过滤掉会让用户看到「选了照片但什么都没发生」。这里在浏览器里重编码：
 * 先降 JPEG 质量，再逐级缩尺寸，直到压进上限。
 *
 * 压不下来（非图片、解码失败、缩到很小仍超限）返回 null，由调用方标记为跳过。
 */
const shrinkToLimit = async (file, limit) => {
  if (file.size <= limit) return file;
  if (!/^image\//i.test(file.type)) return null;

  let bmp;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    return null;
  }

  // 照片一律走 JPEG；PNG 截图保留 PNG（无损，画质更可控）
  const keepPng = /^image\/png$/i.test(file.type);
  const type = keepPng ? 'image/png' : 'image/jpeg';
  const ext = keepPng ? '.png' : '.jpg';
  const base = (file.name || 'image').replace(/\.[a-z0-9]+$/i, '');
  const qualities = keepPng ? [undefined] : [0.9, 0.8, 0.7, 0.6, 0.5, 0.4];

  let w = bmp.width;
  let h = bmp.height;
  for (let round = 0; round < 8; round++) {
    for (const q of qualities) {
      const blob = await new Promise((resolve) => {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
        canvas.toBlob((b) => resolve(b), type, q);
      });
      if (blob && blob.size <= limit) {
        return new File([blob], `${base}${ext}`, { type });
      }
    }
    w = Math.round(w * 0.75);
    h = Math.round(h * 0.75);
    if (w < 480 || h < 480) break;
  }
  return null;
};

/**
 * 批次串行化：两个批次同时跑会共用 turnstilePass / batchAborted，
 * 可能把同一个一次性 token 提交两次，或互相清掉凭证。
 * 这里把批次串成一条链，前一批彻底结束后才处理下一批。
 */
let batchChain = Promise.resolve();

// 本批进度（fileList 里还留着历史记录，不能用它的下标当分母）
let batchStart = 0;
let batchCount = 0;
const addFiles = (files) => {
  // 必须先拷贝成快照再排队：FileList 是 live 的，input.value='' 会把它清空，
  // 而 addBatch 要到微任务里才读它 —— 直接传 FileList 会读到空列表
  const snapshot = Array.from(files || []).filter(Boolean);
  if (!snapshot.length) return batchChain;
  batchChain = batchChain.then(() => addBatch(snapshot)).catch(() => {});
  return batchChain;
};

/**
 * 进度提示。
 *
 * 选完文件到真正发出第一个请求之间有两段等待：拉配置（≤4s）、等验证组件（≤8s）。
 * 这段空白期如果界面毫无动静，用户看到的就是「点了没反应」，
 * 也没法区分是浏览器没把文件交回来、还是组件没加载、还是真的在等。
 */
const setProgress = (msg) => {
  const el = $('#progressTip');
  if (!el) return;
  el.textContent = msg || '';
  el.hidden = !msg;
};

const addBatch = async (files) => {
  const list = Array.from(files || []).filter(Boolean);
  if (!list.length) return;

  // 立刻给出反馈，再进入等待
  setProgress(list.length > 1 ? `已选择 ${list.length} 个文件，正在准备…` : '已选择文件，正在准备…');

  await runtimeReady;

  // 体积过滤（上限来自服务端配置，两平台不同）
  // 超限的先尝试压缩 —— 手机照片几乎都超 EdgeOne 的 0.9MB，
  // 一律丢掉等于「上传没反应」
  const limit = runtime.maxSizeMB * 1024 * 1024;
  const valid = [];
  const skippedNames = [];
  let shrunk = 0;
  for (const f of list) {
    if (f.size <= limit) {
      valid.push(f);
      continue;
    }
    const smaller = await shrinkToLimit(f, limit);
    if (smaller) {
      valid.push(smaller);
      shrunk++;
    } else {
      skippedNames.push(f.name || '未命名文件');
    }
  }
  if (shrunk) notify(`已把 ${shrunk} 张图片压缩到 ${runtime.maxSizeMB}MB 以内`);

  // WebP 会转成 PNG，转换后体积可能变大 —— 必须按同一上限再过滤一次，
  // 否则原文件过关、服务端却 413。
  const converted = await Promise.all(valid.map(toPngIfWebp));
  const ready = [];
  for (const f of converted) {
    if (f.size <= limit) ready.push(f);
    else skippedNames.push(f.name || '未命名文件');
  }

  // 先把全部条目入列并渲染，index 固定下来，再交给队列逐个上传
  batchAborted = '';
  batchStart = fileList.length;
  batchCount = ready.length;
  const tasks = [];
  ready.forEach((file) => {
    const index = fileList.length;
    fileList.push({
      name: file.name || `image-${Date.now()}`,
      status: 'uploading',
      link: '',
      sha: ''
    });
    tasks.push(() => upload(file, index));
  });

  // 压不下来的也要在列表里留痕，否则用户只看到一条转瞬即逝的提示
  skippedNames.forEach((name) => {
    fileList.push({
      name,
      status: 'error',
      link: '',
      sha: '',
      error: `超过 ${runtime.maxSizeMB}MB 上限，压缩后仍超限，已跳过`
    });
  });
  render();

  if (!tasks.length) {
    setProgress('');
    turnstilePass = '';
    batchAborted = '';
    resetTurnstile();
    return;
  }

  // 条目已经在页面上；这一步只影响请求能不能发出去
  setProgress(runtime.turnstile ? '条目已就绪，正在等待人机验证组件…' : '正在上传…');
  await uiReady;
  setProgress(`正在上传 1/${tasks.length}…`);

  await runQueue(tasks);

  // 本批结束：清空凭证并重置组件，下次批量需重新验证一次
  setProgress('');
  turnstilePass = '';
  batchAborted = '';
  resetTurnstile();
};

/**
 * 并发受限的任务队列
 *
 * 为什么不能一次性全部发出：多选图片时若同时发起 N 个上传请求，
 * Cloudflare Pages Functions 需要同时做 N 次 base64 编码（CPU 密集），
 * 容易超出免费额度的 CPU / 内存限制而被中断，响应变成错误页（HTML），
 * 前端 res.json() 解析失败，就显示为「网络错误」。
 * 限制并发数可以显著降低单次请求的资源占用。
 * 这里设为 1（完全串行）：一次只传一张，最稳妥，对免费额度最友好。
 */
const CONCURRENCY = 1;

/* ------------------------------------------------------------------
 * 人机验证（Cloudflare Turnstile）
 *
 * token 是一次性的，所以「一批只验证一次」不能靠复用 token 实现。
 * 做法：本批第一张带 token 上传，后端验证通过后签发一个 HMAC 批次凭证，
 * 后续上传带上该凭证即可；凭证有有效期，且获取它必须先通过一次真实验证。
 * ------------------------------------------------------------------ */

// ⚠️ 当前值是本项目部署所用的 Site Key。Fork 后请换成你自己的 ——
// widget 的 domains 白名单按账户隔离，用别人的 sitekey 会渲染失败。
// Site Key 是公开信息，写在前端无妨；真正需要保密的是 Secret Key，
// 它只能通过 TURNSTILE_SECRET 环境变量留在服务端。
const TURNSTILE_SITEKEY = '0x4AAAAAAF_QvuEK313KdoJ6';

let turnstilePass = ''; // 本批次凭证，批结束后清空
let tsWidgetId = null; // 显式渲染才能拿到，用于 reset
let tsToken = ''; // 由 widget 回调写入

// 验证类错误会让整批后续上传必然失败（token 一次性、已消耗），
// 遇到就中止本批，避免每张都重试一次浪费配额并刷屏报错。
let batchAborted = '';

/**
 * 显式渲染 widget。
 *
 * 为什么不用 <div class="cf-turnstile"> 自动渲染 + getResponse()：
 * 自动渲染依赖脚本加载时机，若脚本未就绪就拿不到 token，
 * 会发出一个没有验证字段的请求，服务端只能报含义不明的失败。
 * 显式渲染可在 callback 里直接拿到 token，并在页面不跳转的场景下
 * 保留 widgetId 以便每次提交后 reset（官方要求）。
 */
const setTurnstileTip = (msg) => {
  const tip = document.getElementById('turnstileTip');
  if (!tip) return;
  if (!msg) {
    tip.hidden = true;
    tip.textContent = '';
    return;
  }
  tip.hidden = false;
  tip.textContent = msg;
};

const renderTurnstile = () => {
  const el = document.getElementById('turnstileWidget');
  if (!el || typeof window.turnstile?.render !== 'function') return false;
  try {
    tsWidgetId = window.turnstile.render(el, {
      sitekey: TURNSTILE_SITEKEY,
      callback: (t) => {
        tsToken = t || '';
        setTurnstileTip('');
      },
      'expired-callback': () => {
        tsToken = '';
      },
      // 失败必须说出来：代理/网络受限、域名不在 widget 白名单都会走到这里，
      // 以前这里静默清空 token，用户看到的就是「验证一直转圈 / 上传没反应」
      'error-callback': (code) => {
        tsToken = '';
        setTurnstileTip(
          `人机验证失败${code ? `（错误码 ${code}）` : ''}：可能是网络或代理被 Cloudflare 拦截，` +
            '也可能该域名不在 Turnstile widget 的域名列表里。换网络/关代理后刷新页面重试。'
        );
      },
      'timeout-callback': () => {
        tsToken = '';
        setTurnstileTip('人机验证超时：请刷新页面重试，或换一个网络。');
      }
    });
    return true;
  } catch {
    return false;
  }
};

// 脚本是 async defer 加载的，轮询等待其就绪
const waitTurnstile = async (timeout = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (typeof window.turnstile?.render === 'function') return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
};

const initTurnstile = async () => {
  if (!(await waitTurnstile())) {
    setTurnstileTip('验证组件加载失败，上传不可用，请检查网络后刷新页面');
    return;
  }
  renderTurnstile();
};

const turnstileToken = () => {
  if (tsToken) return tsToken;
  try {
    return (
      (tsWidgetId != null
        ? window.turnstile?.getResponse?.(tsWidgetId)
        : window.turnstile?.getResponse?.()) || ''
    );
  } catch {
    return '';
  }
};

const resetTurnstile = () => {
  tsToken = '';
  try {
    if (tsWidgetId != null) window.turnstile?.reset?.(tsWidgetId);
  } catch {
    /* 忽略 */
  }
};

const runQueue = async (tasks) => {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const task = tasks[cursor++];
      try {
        await task();
      } catch {
        /* 单个任务内部已处理错误，不中断队列 */
      }
    }
  });
  await Promise.all(workers);
};

const upload = async (file, index) => {
  const item = fileList[index];
  setProgress(`正在上传 ${index - batchStart + 1}/${batchCount}…`);

  // 本批已因验证失败中止，剩余任务直接标记失败，不再发请求
  if (batchAborted) {
    item.status = 'error';
    item.error = batchAborted;
    render();
    return;
  }

  // 单次上传最多尝试 2 次（仅对网络层失败重试）
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // 每次重试都重建 FormData，避免复用已消费的请求体
      const fd = new FormData();
      fd.append('file', file);

      // 人机验证：优先用批次凭证，没有则带上 widget 的 token。
      // 注意：即使 Turnstile 脚本未加载也要走这里 —— 拿不到 token 就明确报错，
      // 而不是「不带字段直接发请求」，否则只会在服务端得到一个含义不明的失败。
      if (runtime.turnstile) {
        if (turnstilePass) {
          fd.append('turnstile_pass', turnstilePass);
        } else {
          const t = turnstileToken();
          if (!t) {
            item.status = 'error';
            item.error = window.turnstile
              ? '请先完成上方的人机验证'
              : '验证组件未加载，请刷新页面重试';
            batchAborted = item.error;
            render();
            return;
          }
          fd.append('cf-turnstile-response', t);
        }
      }

      const res = await fetch(uploadAPI, { method: 'POST', body: fd });
      // 先取文本再解析：Cloudflare 出错时返回的是 HTML 错误页，
      // 直接 res.json() 会抛异常，导致把 HTTP 错误误报成「网络错误」
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }

      // 后端签发批次凭证后，本批后续上传凭它免验证。
      // 失败响应（413/415/502）也会带 pass —— 否则下一张还在用已消耗的 token
      if (data?.turnstile_pass) turnstilePass = data.turnstile_pass;

      if (data?.success && data?.data?.link) {
        item.link = data.data.link;
        item.sha = data.data.sha || '';
        item.status = 'success';
        if (data.data.turnstile_pass) turnstilePass = data.data.turnstile_pass;
        render();
        persist();
        return;
      }

      // 服务端有明确错误信息就展示它；拿不到 JSON 时把响应体开头也贴出来 ——
      // 网关（EdgeOne / Cloudflare）报错返回的是 HTML，里面带着错误码
      item.status = 'error';
      item.error =
        data?.error ||
        `服务端返回 HTTP ${res.status}${text ? `：${text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)}` : ''}`;
      // 验证类失败（403）会让整批必然失败，中止后续请求
      if (res.status === 403) batchAborted = item.error;
      render();
      return;
    } catch {
      // 网络层失败：短暂等待后重试一次
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      item.status = 'error';
      item.error = '网络错误：请求被中断，请重试';
    }
  }
  render();
  persist();
};

// ---------- 渲染 ----------
const iconBtn = (icon, act, label) =>
  `<mdui-button-icon icon="${icon}" title="${label}" data-act="${act}" class="act"></mdui-button-icon>`;

const render = () => {
  toolbar.hidden = fileList.length === 0;

  resultList.innerHTML = fileList
    .map((item, i) => {
      const ok = item.status === 'success';
      const pend = item.status === 'uploading';
      const thumb = ok
        ? `<img src="${escapeHtml(item.link)}" alt="${escapeHtml(item.name)}" loading="lazy" />`
        : pend
          ? `<mdui-circular-progress></mdui-circular-progress>`
          : `<mdui-icon name="broken_image--outlined"></mdui-icon>`;
      return `
      <mdui-card variant="outlined" class="result-item">
        <div class="result-thumb">${thumb}</div>
        <div class="result-main">
          ${ok
            ? `<a class="result-link" title="${escapeHtml(item.name)}" href="${escapeHtml(item.link)}" target="_blank" rel="noopener">${escapeHtml(item.link)}</a>
             <a class="result-md" data-act="md-${i}" title="点击复制 Markdown">${escapeHtml(mdLink(item))}</a>`
            : pend
              ? `<mdui-linear-progress></mdui-linear-progress>`
              : `<span class="result-error">${escapeHtml(item.name)} 上传失败：${escapeHtml(item.error || '')}</span>`}
          ${ok
            ? `<div class="result-actions">
                 ${iconBtn('content_copy--outlined', `copy-${i}`, '复制链接')}
                 ${iconBtn('article--outlined', `md-${i}`, '复制 Markdown')}
                 ${iconBtn('qr_code--outlined', `qr-${i}`, '二维码')}
                 ${iconBtn('open_in_new--outlined', `open-${i}`, '打开原图')}
                 ${iconBtn('delete--outlined', `del-${i}`, '移除')}
               </div>`
            : `<div class="result-actions">${iconBtn('delete--outlined', `del-${i}`, '移除')}</div>`}
        </div>
      </mdui-card>`;
    })
    .join('');
};

// ![文件名](链接)
const mdLink = (item) => `![${item.name || 'image'}](${item.link})`;

const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );

// ---------- 复制 ----------
const copyText = async (text) => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  }
};

// ---------- 二维码 ----------
const showQr = async (text) => {
  try {
    const { toDataURL } = await loadQrcode();
    const url = await toDataURL(text, { width: 480, margin: 1 });
    const el = document.createElement('mdui-dialog');
    el.innerHTML = `
      <div style="display:flex;flex-direction:column;align-items:center;gap:12px;padding:8px">
        <img src="${url}" alt="二维码" style="width:240px;height:240px;border-radius:12px" />
        <mdui-button variant="tonal" data-close>关闭</mdui-button>
      </div>`;
    document.body.appendChild(el);
    el.open = true;
    el.querySelector('[data-close]').addEventListener('click', () => (el.open = false));
    el.addEventListener('close', () => el.remove());
  } catch {
    notify('二维码生成失败');
  }
};

// ---------- 事件 ----------
dropZone.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', (e) => {
  // 先快照再清空：顺序反了的话清空会把还在排队的文件一起清掉
  const picked = Array.from(e.target.files || []);
  e.target.value = '';
  addFiles(picked);
});

['dragenter', 'dragover'].forEach((t) =>
  dropZone.addEventListener(t, (e) => {
    e.preventDefault();
    dropZone.classList.add('is-dragover');
  })
);

['dragleave', 'drop'].forEach((t) =>
  dropZone.addEventListener(t, (e) => {
    e.preventDefault();
    dropZone.classList.remove('is-dragover');
  })
);

dropZone.addEventListener('drop', (e) => addFiles(e.dataTransfer?.files));

// 粘贴上传
document.addEventListener('paste', (e) => {
  const files = e.clipboardData?.files;
  if (files?.length) {
    e.preventDefault();
    addFiles(files);
  }
});

// 结果区按钮（事件委托）
resultList.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const [act, idxStr] = String(btn.dataset.act).split('-');
  const i = Number(idxStr);
  const item = fileList[i];
  if (!item) return;

  if (act === 'copy') notify((await copyText(item.link)) ? '复制成功' : '复制失败');
  else if (act === 'md')
    notify((await copyText(mdLink(item))) ? '已复制 Markdown' : '复制失败');
  else if (act === 'qr') showQr(item.link);
  else if (act === 'open') window.open(item.link, '_blank', 'noopener');
  else if (act === 'del') {
    fileList.splice(i, 1);
    render();
    persist();
  }
});

$('#clearBtn').addEventListener('click', () => {
  fileList = [];
  render();
  persist();
});

$('#copyAllBtn').addEventListener('click', async () => {
  const ok = fileList.filter((i) => i.status === 'success');
  if (!ok.length) return notify('暂无可复制的链接');
  const text = ok.map((i) => i.link).join('\n');
  notify((await copyText(text)) ? `已复制 ${ok.length} 条链接` : '复制失败');
});

$('#copyAllMdBtn').addEventListener('click', async () => {
  const ok = fileList.filter((i) => i.status === 'success');
  if (!ok.length) return notify('暂无可复制的链接');
  const text = ok.map(mdLink).join('\n');
  notify((await copyText(text)) ? `已复制 ${ok.length} 条 Markdown` : '复制失败');
});

// 主题切换
$('#themeBtn').addEventListener('click', async () => {
  const cur = await getTheme();
  const next = cur === 'dark' ? 'light' : 'dark';
  setTheme(next);
  $('#themeBtn').setAttribute('icon', next === 'dark' ? 'light_mode--outlined' : 'dark_mode--outlined');
});

/**
 * 启动顺序：先问服务端要不要验证、上限多大，再决定是否渲染 widget。
 *
 * 之前是在页面末尾无条件 initTurnstile()，服务端没配 TURNSTILE_SECRET 的部署
 * 仍会强制要求 token —— 与「删掉环境变量即完全放行」的设计相反。
 */
const boot = async () => {
  await loadRuntime();

  const box = document.getElementById('turnstileBox');
  if (runtime.turnstileError) {
    // 配置不自洽（只配了 secret 没配 hostnames）：明确提示，不要渲染一个过不去的挑战
    notify(runtime.turnstileError);
    if (box) box.style.display = 'none';
  } else if (runtime.turnstile) {
    await initTurnstile(); // 脚本 async defer 加载，内部会等待其就绪
  } else if (box) {
    box.style.display = 'none'; // 服务端未启用验证：整块收起
  }

  uiReadyResolve();
  render();
};

boot();
