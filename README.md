# GH-ImgBed 图床

一个零服务器成本的免费图床：**图片存进你自己的 GitHub 仓库**，通过边缘节点缓存分发。

前端是纯静态页面，后端是几个边缘函数。没有数据库、没有自建服务器、没有构建步骤。

**一套代码，两个平台**：同一份仓库可以同时部署到 Cloudflare Pages 与 EdgeOne Pages / Makers，
函数逻辑只有一份（`lib/`），各平台的差异只剩入口里几个常量。

| | Cloudflare Pages | EdgeOne Pages |
|---|---|---|
| 函数目录 | `functions/` | `edge-functions/` |
| 上传路由 | `functions/upload.js` | `edge-functions/upload.js` |
| 访问路由 | `functions/v2/[[vkey]].js` | `edge-functions/v2/[[default]].js` |
| 单文件上限 | **20MB** | **0.9MB**（平台请求体硬限制 1MB） |
| 部署说明 | [DEPLOY.md 第三节](./DEPLOY.md) | [DEPLOY.md 第四节](./DEPLOY.md) |

> 两个平台用**同一套 `lib/` 业务代码**，差异（上限、超时写法、waitUntil 位置、
> 缓存头）都在入口或核心里的一个分支解决。历史上有过 `edgeone` 分支，
> 两份代码已漂移，现在已合并回 `main`，见 [DEPLOY.md 附录](./DEPLOY.md)。

## 特性

**存储**

- **数据自主** — 图片存在你自己的 GitHub 仓库，不依赖任何第三方图床服务
- **不会过期** — 没有「X 个月未访问自动删除」的策略
- **可以删除** — 上传响应返回 `sha`，可精确删除单个文件
- **仓库可私有** — 访问代理携带令牌回源，代码无需开源

**安全**

- **可选人机验证** — 接入 Cloudflare Turnstile，一次验证放行整批上传
- **批次凭证绑定 IP** — 验证一次换来的 10 分钟凭证只对同一权威 IP 有效，转给别人即失效
- **限流** — 函数内按 IP 兜底限速（每实例 120 次/分钟），平台 WAF 规则为权威限流（见 DEPLOY.md）
- **只出图片** — 上传端扩展名白名单（无 svg/html），访问端强制 `Content-Type` + `nosniff` + sandbox CSP
- **配置自协商** — 前端启动时向服务端要「上限多少、要不要验证」，同一份前端适配两个平台
- **串行上传** — 一次只传一张，避免并发触发边缘函数的资源上限
- **错误可见** — 上传失败会显示服务端给出的具体原因，而不是笼统的「网络错误」

**分发**

- **边缘缓存** — 使用平台 Cache API 确定性缓存，首次访问即生效，无需等第三方 CDN 预热
- **链接与后端解耦** — 访问统一走 `/v2/` 代理，日后更换存储或 CDN，已发布的老链接一个字都不用改
- **免域名** — 可用平台提供的默认域名，也支持绑定自己的域名

**使用**

- 点击 / 拖拽 / **粘贴**上传，支持多选
- 每条结果可：复制链接、复制 Markdown、查看二维码、打开原图、移除
- 一键复制全部链接或全部 Markdown
- 上传历史存 localStorage，刷新后仍在
- 深浅主题切换（未选择时跟随系统）
- 小屏适配：安全区、44px 触控目标、响应式布局

## 技术栈

| 部分 | 说明 |
|---|---|
| 页面 | 原生 HTML + JavaScript，无框架、无构建 |
| 组件 | [mdui 2](https://www.mdui.org/)（Web Components，CDN 引入） |
| 图标 | Material Icons 字体（本地自托管） |
| 二维码 | qrcode（CDN，按需动态加载） |
| 人机验证 | Cloudflare Turnstile（可选，仅保护上传接口） |
| 业务逻辑 | `lib/upload-core.js`、`lib/v2-core.js`（两平台共用） |
| 平台入口 | `functions/`（Cloudflare）、`edge-functions/`（EdgeOne） |

## 快速开始

完整步骤见 [DEPLOY.md](./DEPLOY.md)，这里是精简版。

### 1. 准备存图位置

图片写入仓库的 **`images` 分支**。建议该分支为**孤儿分支**（无父提交），与代码历史完全隔离：

```bash
git switch --orphan images
git rm -rf .
echo "# 图库" > README.md
git add README.md
git commit -m "init: 图片存储分支"
git push -u origin images
```

可以是独立仓库，也可以是代码仓库的一个分支 —— 后者只需一个仓库一个令牌。

> **分支名固定为 `images`，不能自定义**：访问代理不校验路径，
> 若图片与代码同分支，代码文件可能被构造路径读到。固定分支是安全隔离的前提。

### 2. 创建专用令牌

到 https://github.com/settings/personal-access-tokens/new 生成 **Fine-grained personal access token**：

- Repository access → 只选存图用的那个仓库
- Permissions → **Contents: Read and write**

只给这一个仓库、只给这一项权限。即便泄露，损失也仅限于该仓库。

### 3. 配置环境变量并部署

两个平台的环境变量名字完全一样：

| 变量名 | 说明 | 必填 |
|---|---|---|
| `GITHUB_TOKEN` | 上一步的令牌 | ✅ |
| `GITHUB_OWNER` | 存图仓库的所有者用户名 | ✅ |
| `GITHUB_REPO` | 存图仓库名 | ✅ |
| `GITHUB_PATH` | 仓库内子目录，留空则存根目录（链接更短） | 可选 |
| `TURNSTILE_SECRET` | Turnstile 的 **Secret Key**（不是 Site Key） | 可选 |
| `TURNSTILE_HOSTNAMES` | 实际访问用的完整主机名，逗号分隔 | 启用验证时必填 |
| `IMG_CDN` | 设为 `jsdelivr` 时访问代理改走 jsDelivr | 可选 |

> ⚠️ **Fork 后必做**：把 `assets/app.js` 里的 `TURNSTILE_SITEKEY` 换成你自己的。
> 仓库里那个属于本项目当前部署，它的 domains 白名单不含你的域名，直接部署会渲染失败。
> 它与 Secret Key 必须来自**同一个 widget**。

> Turnstile 的 Site Key 和 Secret Key **长得几乎一样**（都以 `0x4AAAAAAA` 开头），
> 极易填错。Site Key 写在 `assets/app.js` 里（公开无妨），Secret Key 只能进环境变量。
> 填错会报 `invalid-input-secret`。

> `TURNSTILE_HOSTNAMES` 必须是**完整主机名**（如 `img.5al.top`，不能只写 `5al.top`），
> 且与 Turnstile 控制台里该 widget 的 domains **完全一致**。生产环境不要含 `localhost`。

Production 和 Preview 两个环境都要加。改完需**重新部署**才生效。

构建设置（两个平台都是）：**Framework preset = None，Build command 留空，输出目录 `/`**。

> ⚠️ 另外务必限制「哪些分支触发构建」，否则每次上传图片推送到 `images` 分支都会触发一次构建，
> 很快耗尽免费额度（Cloudflare 500 次/月，EdgeOne 500 次/月）。

## 工作原理

```
上传：浏览器 ──> /upload ──┬─ 人机验证（可选）──> GitHub Contents API ──> images 分支
访问：浏览器 ──> /v2/<path> ──┬─ 命中边缘缓存 → 直接返回
                              └─ 未命中 → GitHub Raw → 写缓存 → 返回
```

浏览器始终只与边缘节点通信，回源由服务端完成。
因此**访客所在网络能否直连 GitHub 并不影响访问**。

- `lib/upload-core.js` — 接收图片，base64 后写入 GitHub；文件名格式为 `YYMMDD-5位随机.扩展名`
- `lib/v2-core.js` — 访问代理，Cache API 缓存，未命中回源 GitHub Raw
- `functions/*`、`edge-functions/*` — 各平台入口，只声明「哪个平台、上限多大」
- 人机验证**只保护上传**，不保护 `/v2/` —— 那是出图用的，加验证图就无法外链了

### 一个端点，两套部署

前端启动时先 `GET /upload` 拿运行时配置：

```json
{ "success": true, "data": { "platform": "edgeone", "maxBytes": 943718, "maxMB": 0.9, "turnstile": true } }
```

于是同一份 `assets/app.js` 在两个平台上都能自动显示正确的上限、自动决定要不要渲染验证框。
拿不到配置时按最保守假设继续（0.9MB、需要验证）。

### 人机验证：一次验证放行整批

Turnstile token 是**一次性**的，无法在多张图之间复用。所以用后端签发凭证解决：

```
第 1 张  ──带 token──> 后端 siteverify ──通过──> 签发 HMAC 凭证（10 分钟）
第 2..N 张 ──带凭证──> 后端校验签名与有效期 ──通过──> 写入 GitHub
```

凭证是用 `TURNSTILE_SECRET` 做的 HMAC-SHA256 签名，无法伪造 —— 攻击者仍须
先通过一次真实验证才能拿到。批次结束后前端重置组件，下次批量需重新验证一次。

后端比对 siteverify 返回的 `hostname`，只接受为本站签发的 token。因为任何人都能
自己建一个 widget（域名填他自己的）拿到真实 token，只查 `success` 是不够的。

## 绑定自定义域名（可选）

- **Cloudflare Pages** → Custom domains → Set up a domain，CNAME 与证书自动配置
- **EdgeOne Pages** → 域名管理 → 添加域名，按提示加 CNAME，证书自动签发

链接由服务端按请求域名自动拼接，绑完无需改任何代码，重新部署一次即可：

```
https://img.example.com/v2/261010-k7f2m.png
```

> 换域名后 Turnstile 两处都要跟着改：控制台的 domains 白名单，与 `TURNSTILE_HOSTNAMES`。

## 已知限制

| 限制 | Cloudflare 版 | EdgeOne 版 |
|---|---|---|
| 单文件上限 | 20MB（代码校验） | **0.9MB**（平台请求体 1MB 硬限制） |
| 单次 CPU | 10ms（免费版，I/O 不计） | 200ms |
| 构建次数 | 500 次/月 | 500 次/月 |
| 请求/执行额度 | 10 万次/天 | 300 万次/月 |
| 访问路径白名单 | 按扩展名白名单（png/jpg/jpeg/gif/webp/avif/bmp），其余 404 | 同左 |
| GitHub API 限额 | 5000 次/小时，个人图床足够 | 同左 |
| 仓库体积 | 建议 1GB 以内 | 同左 |
| 国内访问 | 大陆无边缘节点，可能被路由到境外；可设 `IMG_CDN=jsdelivr` | 国际版主要走海外节点；同样可设 `IMG_CDN=jsdelivr` |
| 外部依赖 | mdui、qrcode 走 CDN；启用人机验证后额外加载 `challenges.cloudflare.com` | 同左 |

## 部署前自检

```bash
export GITHUB_TOKEN='github_pat_xxx'
export GITHUB_OWNER='你的用户名'
export GITHUB_REPO='你的仓库'
python3 scripts/verify_upload.py
```

脚本会依次检查令牌有效性、仓库可访问性、写入权限、链接可访问性，并自动清理测试文件。

共用逻辑的行为测试（不需要任何密钥，纯本地）：

```bash
node scripts/test_core.mjs
```

覆盖：配置端点两个平台的上限、方法校验、缺字段、超限 413、缓存头、
多段路径拼接、私有仓库令牌只在回源 GitHub 时才发送、路径穿越与查询串绕过、
继承属性扩展名、缓存命中的安全头、凭证绑定 IP 与旧格式过渡、重复 PUT 去重、进程内限流。

## 本地开发

```bash
python3 -m http.server 8080
# 打开 http://localhost:8080
```

> 上传接口由边缘函数提供，本地静态服务器无法调用，界面可预览，完整测试需部署后。
> EdgeOne 可用 `edgeone pages dev` 本地跑边缘函数。

## 目录结构

```
index.html                      页面结构
assets/app.css                  样式：设计令牌、深浅主题、响应式
assets/app.js                   逻辑：上传、列表、复制、二维码、主题
                                └─ 含 TURNSTILE_SITEKEY，Fork 后须换成自己的
assets/fonts.css                Material Icons 字体声明（本地）
assets/fonts/*.woff2            Material Icons 字体文件（filled / outlined）
lib/upload-core.js              上传核心（两平台共用）
lib/v2-core.js                  访问代理核心（两平台共用）
functions/upload.js             Cloudflare 入口 → /upload
functions/v2/[[vkey]].js        Cloudflare 入口 → /v2/<path>
edge-functions/upload.js        EdgeOne 入口 → /upload
edge-functions/v2/[[default]].js EdgeOne 入口 → /v2/<path>
scripts/verify_upload.py        部署前自检（真实令牌）
scripts/test_core.mjs           共用逻辑行为测试（无密钥）
DEPLOY.md                       部署说明（两平台）
```

> 两个平台的目录可以共存于同一分支：Cloudflare 只认 `functions/`，EdgeOne 只认
> `edge-functions/`，互不干扰（已实测：EdgeOne 会完全忽略 `functions/`）。

> **图标说明**：mdui 的 CSS 不含图标字体。本项目将 Material Icons 字体下载到
> `assets/fonts/` 并本地声明，**不引用 fonts.googleapis.com**（该域名在中国大陆不可访问）。
> 字体名须与 mdui 期望的完全一致（`Material Icons` / `Material Icons Outlined`），
> 且需开启 `font-feature-settings: 'liga'`（mdui 自身不设置），否则连字不生效、图标会显示为文字。

> **上传调优**：`assets/app.js` 里的 `CONCURRENCY` 控制同时上传的数量，默认 `1`（串行）。
> 多选图片时若并发过高，函数需同时做多次 base64 编码，可能超出 CPU 限额而被中断。
> 除非确认额度充足，否则不建议调大。

## 许可

[MIT](./LICENSE)
