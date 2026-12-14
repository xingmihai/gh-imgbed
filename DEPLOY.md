# 部署说明

全程不需要自己的服务器。整个图床由三部分组成：

| 部分 | 说明 | 位置 |
|---|---|---|
| 静态页面 | `index.html` + `assets/`，无需构建 | 平台通用 |
| 上传函数 | 写入 GitHub 仓库的 `images` 分支 | `functions/upload.js` / `edge-functions/upload.js` |
| 访问函数 | 回源 GitHub Raw + 边缘缓存 | `functions/v2/[[vkey]].js` / `edge-functions/v2/[[default]].js` |
| 业务逻辑 | 两平台共用的唯一实现 | `lib/upload-core.js`、`lib/v2-core.js` |

预计耗时 15 分钟。

---

## 选哪个平台

| | Cloudflare Pages | EdgeOne Pages |
|---|---|---|
| 函数目录 | `functions/` | `edge-functions/` |
| 单文件上限 | **20MB** | **0.6MB**（EdgeOne 函数 CPU/时长配额所致，前端会自动压到这个值以内） |
| 单次 CPU | 10ms（I/O 不计） | 200ms |
| 额度 | 请求 10 万/天，构建 500 次/月 | 执行 300 万次/月，构建 500 次/月 |
| 国内访问 | 大陆无边缘节点 | 国际版主要走海外节点 |

**照片直传（3~5MB）选 Cloudflare；截图、压缩图两者都行。**
两个平台可以同时部署、共用同一个 GitHub 仓库与同一个 `images` 分支 ——
因为文件名带随机串，互不冲突。也可以只用一个。

> 两个平台的函数目录互不干扰：Cloudflare 只认 `functions/`，EdgeOne 只认
> `edge-functions/`（实测 EdgeOne 会完全忽略 `functions/`）。所以**一个分支能同时装下两套**，
> 不需要再维护两条分支。部署时两边都指向 `main` 即可。

---

## 一、准备 `images` 分支（两平台通用）

图片写入仓库的 **`images` 分支**。分支名在代码中是硬编码常量，**不可自定义**。

该分支应为**孤儿分支**（没有父提交），这样图片历史和代码历史完全独立、互不干扰：

```bash
git switch --orphan images
git rm -rf .
echo "# 图库" > README.md
git add README.md
git commit -m "init: 图片存储分支"
git push -u origin images
```

完成后记下 `所有者用户名` 和 `仓库名`。

> **为什么必须是独立分支**
>
> 访问代理 `/v2/` 不校验请求路径。若图片与代码同处一个分支，
> 理论上可以构造路径让代理读到代码文件。孤儿分支里只有图片，
> 代码不在访问范围内，天然隔离。
>
> 因此：**不要往 `images` 分支放任何非图片文件，也不要把图片传到代码分支。**

### 仓库可以是私有的

访问函数在配置了 `GITHUB_TOKEN` 时会携带认证头回源，所以**存图仓库不必设为 public**。

> 只有把 `IMG_CDN` 设为 `jsdelivr` 时才需要仓库公开 —— jsDelivr 只能读公开仓库。
> 代码里已经做了限制：认证头只发给 `raw.githubusercontent.com`，不会发给 jsDelivr。

> **建议给 `images` 分支加删除保护**：GitHub → Settings → Branches → Add branch ruleset
> → 分支填 `images` → 勾 **Restrict deletions**。图片全在这一个孤儿分支上，
> 误删一次所有已发布链接全部失效。

---

## 二、创建专用令牌（两平台通用）

到 https://github.com/settings/personal-access-tokens/new 生成 **Fine-grained personal access token**：

| 配置项 | 填写 |
|---|---|
| Token name | 随意，如 `gh-imgbed-upload` |
| Expiration | 建议 90 天或 1 年 |
| Repository access | **Only select repositories** → 只勾存图用的那个仓库 |
| Permissions | Repository permissions → **Contents: Read and write** |

生成后复制那串 `github_pat_...`，**只填进平台的环境变量，不要写进任何代码文件**。

> ⚠️ 只给这一个仓库、只给 Contents 读写这一项权限。即便泄露，损失也仅限于该仓库。

---

## 三、部署到 Cloudflare Pages

### 3.1 构建设置

| 配置项 | 值 |
|---|---|
| Framework preset | **None**（不要选 Vue） |
| Build command | 留空 |
| Build output directory | `/`（项目根目录） |

### 3.2 环境变量

Pages 项目 → **Settings** → **Environment variables** → Add：

| 变量名 | 值 | 必填 |
|---|---|---|
| `GITHUB_TOKEN` | 上一步的令牌 | ✅ |
| `GITHUB_OWNER` | 存图仓库的所有者用户名 | ✅ |
| `GITHUB_REPO` | 存图仓库名 | ✅ |
| `GITHUB_PATH` | 仓库内子目录，留空则存根目录 | 可选 |

> Production 和 Preview 两个环境都要加，否则预览部署上传会报错。
> 改完环境变量后需要 **重新部署** 才会生效。

### 3.3 ⚠️ 关闭分支预览构建（必做）

Cloudflare Pages → **Settings** → **Builds & deployments**：

- **Branch Preview** 设为 `None`，或只勾选 `main`

否则**每次上传图片推送到 `images` 分支都会触发一次构建**。
Pages 免费额度是**每月 500 次构建**，传几十张图就可能耗尽。

> 替代方案：在 **Build watch paths** 中只填代码路径
> （`index.html`、`assets/**`、`lib/**`、`functions/**`、`edge-functions/**`），
> 忽略图片分支的变更。

---

## 四、部署到 EdgeOne Pages

### 4.1 导入仓库

EdgeOne Pages 国际版（edgeone.ai）→ 创建项目 → 导入 GitHub 仓库 →
**分支选 `main`**（不要选 `images`）。

| 配置项 | 值 |
|---|---|
| Framework preset | **None / Other**（纯静态，无构建） |
| Build command | 留空 |
| Output directory | `/` |

`edge-functions/` 会被自动识别并生成路由：

```
edge-functions/upload.js            →  /upload
edge-functions/v2/[[default]].js    →  /v2/<任意多级路径>
```

> **静态资源路由优先**：`/upload` 和 `/v2/` 下没有静态文件，才会落到函数。
> 若你在这两个路径下放了文件，函数会被遮蔽。

> ⚠️ 每次往 `images` 分支推图都会触发构建（免费版 500 次/月）。
> 建议在项目设置里限制触发构建的分支，或只监听 `index.html`、`assets/**`、
> `lib/**`、`edge-functions/**`。

### 4.2 环境变量

项目设置 → 环境变量（Production / Preview 各自配置）：

| 变量 | 值 |
|---|---|
| `GITHUB_TOKEN` | 第二节的令牌 |
| `GITHUB_OWNER` | 存图仓库所有者（用户名或组织名） |
| `GITHUB_REPO` | 存图仓库名 |
| `GITHUB_PATH` | 可选，留空存根目录（链接更短） |
| `TURNSTILE_SECRET` | 可选，Turnstile 的 **Secret Key** |
| `TURNSTILE_HOSTNAMES` | 启用验证时必填，完整主机名 |

改完需**重新部署**才生效。EdgeOne 的环境变量**不会**从 Cloudflare 同步过来。

> 免费版环境变量值长度上限 500 字节，令牌远小于此，无碍。

---

## 五、验证

先跑一次链路自检（两个平台都是一样的检查，直接在本地跑）：

```bash
export GITHUB_TOKEN='github_pat_xxx'
export GITHUB_OWNER='你的用户名'
export GITHUB_REPO='你的仓库名'
python3 scripts/verify_upload.py
```

脚本会依次检查：令牌有效性 → 仓库可访问性 → 写入权限 → 链接可访问性，
并在结束时自动清理测试文件。

> 脚本默认写入 `images` 分支（与线上一致）。若提示 403，通常是令牌缺 `Contents` 写权限。

再跑一次共用逻辑的行为测试（不需要密钥，纯本地，17 项）：

```bash
node scripts/test_core.mjs
```

然后打开站点，上传一张图确认：

- 上传中显示环形进度，完成后显示缩略图
- 链接可点开
- 刷新页面后历史仍在
- 多选 3 张 → 一次验证，依次上传成功（启用验证时）

> 页面加载时会先 `GET /upload` 拿运行时配置（平台名、上限、是否要验证）。
> 打不开或配置拿不到，前端会按很保守的 0.6MB + 需要验证继续跑。

---

## 六、绑定自定义域名（建议 EdgeOne 必做）

- **Cloudflare Pages** → Custom domains → Set up a domain，填入域名（如 `img.example.com`）。
  若 DNS 已托管在 Cloudflare，CNAME 与证书自动配置；否则到 DNS 商处手动加 CNAME 指向 `项目名.pages.dev`。
- **EdgeOne Pages** → 项目 → 域名管理 → 添加域名，按提示加 CNAME，证书自动签发。

> ⚠️ **EdgeOne 的默认域名是预览链接，会过期。**
> 形如 `项目名.edgeone.dev` 的地址带签名（`eo_token`/`eo_time`），过期后整站返回
> `401 UNAUTHORIZED`，响应头带 `X-EOP-MSG: eo_time missing`，页面提示
> 「Site Owner: Click "Preview" in the console for a new link」。
> 现象很容易误判成代码坏了 —— 此时**连首页和静态资源一起 401**，而 Cloudflare 侧同一份代码正常。
> 长期使用就在域名管理里绑自己的域名（或控制台重新取一条带签名的预览链接，但会再次过期）。

链接由服务端按请求域名自动拼接，**绑完无需改任何代码**，重新部署一次即可：

```
https://img.example.com/v2/261010-k7f2m.png
```

> ⚠️ **域名换了，Turnstile 两处都要跟着改**：
> 1. Turnstile 控制台 → 该 widget 的 **domains** 加上新域名
> 2. `TURNSTILE_HOSTNAMES` 填**完整主机名**（如 `img.5al.top`，不能只写 `5al.top`）

---

## 七、人机验证（可选）

> 🔄 **轮换 widget 后必须同步三处**：
> ① `TURNSTILE_SECRET` 换成**新 widget 的** Secret Key —— 旧 secret 与新 sitekey 不配对，
>    所有上传会报 `invalid-input-secret`；② Turnstile 控制台该 widget 的 **domains** 加上
>    实际访问域名；③ `TURNSTILE_HOSTNAMES` 填同样的**完整主机名**。三者必须来自同一 widget。
>
> ⚠️ 若两个平台同时部署且**共用同一个 widget**，控制台 domains 需同时包含两边的域名，
> `TURNSTILE_SECRET` 两边填同一个值，`TURNSTILE_HOSTNAMES` 则各填自己那套的完整主机名。

防止脚本批量刷上传接口。基于 Cloudflare Turnstile。
Turnstile 是纯 HTTP 调用，不依赖部署平台。

> ⚠️ **Fork 后必做：把 Site Key 换成你自己的**
>
> `assets/app.js` 顶部的 `TURNSTILE_SITEKEY` 是**本项目当前部署所用的**，直接部署不会生效 ——
> 该 widget 的 domains 白名单按账户隔离，不含你的域名，验证组件会渲染失败。
>
> ```js
> const TURNSTILE_SITEKEY = '0x4AAAAAAF_QvuEK313KdoJ6'; // ← 换成你自己的
> ```

两串密钥的分工（都以 `0x4AAAAAAA` 开头，极易混淆）：

| | 放哪 | 是否公开 |
|---|---|---|
| **Site Key** | `assets/app.js`（前端） | 公开无妨，用于**生成**挑战 |
| **Secret Key** | 环境变量 `TURNSTILE_SECRET` | 必须保密，用于**校验**结果 |

两者必须来自**同一个 widget**，否则会报 `invalid-input-secret`。

### 为什么需要两处配置

| 配置 | 位置 | 作用 |
|---|---|---|
| widget 的 domains | Turnstile 控制台 | 哪些域名**能签发** token |
| `TURNSTILE_HOSTNAMES` | 你的环境变量 | 只接受**为你签发**的 token |

两处都要。只配控制台是不够的：任何人都能自己建一个 widget（域名填他自己的），
通过挑战后把 token 提交给你的接口，Cloudflare 会如实回答 `success=true` ——
那确实是真的 token，只是不是为你签发的。所以后端必须比对 `hostname`。

### 配置步骤

**1. 拿到密钥**

Turnstile 控制台创建 widget 后得到 **Site Key** 和 **Secret Key** 两串。

- **Site Key** 填到 `assets/app.js` 的 `TURNSTILE_SITEKEY`（公开无妨）
- **Secret Key** 填进环境变量，不要写进代码或贴进聊天

> ⚠️ 若已混淆，直接在控制台重新生成一个 Secret Key 最省事。

**2. 加环境变量**

| 变量名 | 值 |
|---|---|
| `TURNSTILE_SECRET` | widget 的 **Secret Key** |
| `TURNSTILE_HOSTNAMES` | 实际访问用的完整主机名，如 `img.5al.top` |

多个用逗号分隔，如 `img.5al.top,gh-imgbed.pages.dev`。

> ⚠️ 必须是**完整主机名**（含子域名）。`5al.top` 不等于 `img.5al.top`，
> 填错会导致所有上传返回「主机名不匹配」。
> 生产环境**不要**包含 `localhost` 或 `127.0.0.1`。

**3. 控制台也要加同一个域名**

Turnstile 控制台 → 该 widget 的 domains 里必须有你的实际访问域名。
缺了它 token 根本签发不出来，widget 会直接报错。

**4. 重新部署**

### 验证逻辑

一次批量上传只需验证一次：

```
第 1 张 ──带 token──> 后端 siteverify ──通过──> 签发批次凭证 ──> 写入 GitHub
第 2..N 张 ──带凭证──> 后端校验 HMAC 签名 ──通过──> 写入 GitHub
```

Turnstile token 是**一次性**的，无法复用；所以由后端在首次验证通过后
签发一个 HMAC 签名的短期凭证（10 分钟），本批后续上传凭它放行。
凭证无法伪造 —— 攻击者仍须先通过一次真实验证才能拿到。

批次结束后前端重置组件，下次批量需重新验证一次。

> 未配置 `TURNSTILE_SECRET` 时行为不变（完全放行）。前端会发现这一点并**自动收起验证卡片** ——
> 它启动时从 `GET /upload` 读到 `turnstile: false`。所以随时可以启用或停用，
> 万一验证出问题，删掉这个变量就能立刻恢复，不需要改前端。
>
> ⚠️ 只配 `TURNSTILE_SECRET`、没配 `TURNSTILE_HOSTNAMES` 是**配置错误**：
> `GET /upload` 会返回 `turnstile: false` 且 `turnstileError` 非空，页面直接提示，
> POST 会以 500 拒绝 —— 不会假装验证可用然后让用户卡在永远过不去的挑战上。

### 上传报「人机验证未通过」怎么排查

错误提示里会带上具体原因，对照这张表定位：

| 提示 | 原因 | 处理 |
|---|---|---|
| `invalid-input-secret` | Secret Key 填错，或误填成了 Site Key | 重新复制该 widget 的 Secret Key |
| 「主机名不匹配：本站接受 X，实际为 Y」 | 访问域名与 `TURNSTILE_HOSTNAMES` 不一致 | 按提示里的 `Y` 填进去 |
| `timeout-or-duplicate` | token 已被用过，或超过 300 秒 | 刷新页面重新验证 |
| `invalid-input-response` | token 无效或已过期 | 同上 |
| `missing-input-response` | 前端没把 token 传上来 | 检查 widget 是否渲染成功 |
| 「未收到验证凭据…收到的字段：file」 | 请求里完全没有验证字段 | 刷新页面；若持续出现，检查脚本是否被拦截 |
| 「验证组件未加载，请刷新页面重试」 | `challenges.cloudflare.com` 脚本没加载成功 | 检查网络能否访问该域名 |
| 「验证服务请求失败：`net_exception_connect_timeout`」 | **EdgeOne 边缘节点出站连不上 `challenges.cloudflare.com`** | 迁到 Cloud Functions（出口不同），或停用验证 |
| 「验证服务请求失败：`net_exception_timeout`」 | 出站到 Cloudflare 读超时 | 代码已把连接/读超时提到 15s/20s；仍超时同上 |

> **关于 siteverify 出站**：这句报错发生在**服务端函数拿不到 Cloudflare 的响应**时，
> 不是 secret 错、也不是 hostname 错（那两种情况都会收到 HTTP 响应，报别的错）。
> 代码已做两处适配：① 在 EdgeOne 上用原生 `eo.timeoutSetting`（其默认连接超时只有 3s，
> 跨境太短），设成 15s 连接 / 20s 读；② Cloudflare 上继续用标准 `AbortController`。
> 异常名会原样回显，方便区分「连不上」和「读超时」。

---

## 八、限流（第二道防线）

Turnstile 挡住的是「没有通过验证的匿名刷量」，挡不住「过了验证之后持续刷」。
批次凭证在 10 分钟内可反复使用（已绑定权威 IP，换 IP 即失效），
但同一 IP 内仍没有次数上限，所以限流分两层：

**代码层（best-effort）**：`lib/upload-core.js` 里有进程内计数 ——
每个函数实例、每个权威 IP 每分钟最多 **120 次** POST，超过返回 429。
边缘函数无状态、实例不共享内存，所以这只是兜底，不是权威限流。

**平台层（权威，必须配）**：按 IP 的限速规则。

> 阈值要能装下一批**串行**上传 —— 前端一次批量可能几十张，
> 所以建议 **120 次 / 分钟**（代码层就是这个值），不要用 10 次/分钟那种会截断批量的数。

**Cloudflare Pages**（项目所在 zone）：
Security → WAF → Rate limiting rules → Create rule

| 项 | 值 |
|---|---|
| 匹配 | Path equals `/upload` |
| 方法 | POST |
| 统计维度 | IP |
| 阈值 | 120 次 / 1 分钟 |
| 动作 | Block，持续 1 分钟 |

**EdgeOne**：该域名对应的站点 → 安全防护 → 速率限制：
路径 `/upload`、维度 IP、阈值 120 次/分钟、动作拦截
（入口名以控制台当前版本为准；没有该功能时以代码层 + Turnstile 为准）。

> 阈值可按自己的使用习惯调整，但要 ≥ 单批张数 —— 前端是**串行**上传，
> 一次会话通常几张到几十张。
>
> 没配 `TURNSTILE_SECRET` 时 `/upload` 是完全开放的（CORS 也是 `*`），
> 这条限速就是唯一的护栏，务必配上。

---

## 九、日常维护

### 删除单张图片

每次上传的响应里带有 `sha`，浏览器已存在 localStorage。用它可精确删除：

```bash
curl -X DELETE \
  -H "Authorization: Bearer $GITHUB_TOKEN" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/<owner>/<repo>/contents/<path> \
  -d '{"message":"delete","sha":"<上传时返回的 sha>","branch":"images"}'
```

也可以在 GitHub 网页上直接删除文件。

> 注意：边缘缓存最长保留 1 年。删除后如需立即生效，要去平台后台清缓存
> （Cloudflare：Caching → Configuration → Purge Everything；EdgeOne：站点列表 → 清除缓存）。

### 更换令牌

令牌到期后重新生成一个，更新平台的 `GITHUB_TOKEN` 环境变量并**重新部署**。

### 仓库满了

GitHub 建议单仓库控制在 1GB 以内。超了就：

1. 新建仓库，建 `images` 孤儿分支
2. 改 `GITHUB_REPO` 环境变量
3. 重新部署

旧仓库的链接会失效，如需保留可保留旧仓库不动、只切换新图。

---

## 十、已知限制

| 限制 | 说明 |
|---|---|
| 单文件上限 | Cloudflare 20MB / EdgeOne 0.6MB（受函数 CPU/时长配额限制，0.9MB 时大图会被平台掐断成 502） |
| 访问路径未做白名单 | 依赖 `images` 孤儿分支隔离；不要往该分支放非图片文件 |
| GitHub API 限额 | 5000 次/小时，个人图床足够 |
| 构建次数 | 两个平台都是 500 次/月 |
| 仓库体积 | 建议 1GB 以内 |
| 国内访问 | Cloudflare 在中国大陆无边缘节点；EdgeOne 国际版主要走海外节点。可设 `IMG_CDN=jsdelivr` 改走 jsDelivr 回源 |

### EdgeOne 免费版配额

| 项目 | 额度 |
|---|---|
| 构建 | 500 次/月 |
| Edge Functions 执行 | 300 万次/月 |
| Edge Functions CPU 时间 | 300 万 ms/月（单次 200ms） |
| Edge Functions 请求 body | **1 MB** |
| Cloud Functions 请求 body | 6 MB |
| 自定义域名 | 200 个，免费 SSL |
| 单项目存储 | 5 GB / 20000 文件 |

> 单次 CPU 200ms 不含 I/O 等待。0.9MB 的 base64 编码是纯 CPU 操作，
> 若发现大图上传卡住，可适当把入口里的 `maxBytes` 再调小一点。

---

## 十一、常见问题

**上传返回 403**
令牌缺 `Contents: Read and write`，或 Repository access 没包含该仓库。

**上传返回 422**
通常是同名文件冲突，代码会自动换名重试 6 次；若仍失败，检查分支是否存在。
EdgeOne 上若报 `Branch images not found`，说明 `images` 分支不存在 —— GitHub **不会**自动创建。

**上传返回 413**
超过该平台的单文件上限（Cloudflare 20MB / EdgeOne 0.6MB）。
EdgeOne 想传更大图需迁到 Cloud Functions，见文末附录 B。

**上传返回 415**
扩展名不在白名单里（png / jpg / jpeg / gif / webp / avif / bmp）。
svg 与 html 被有意排除 —— 它们能在图床域名下执行脚本。

**多选上传时部分失败**
前端已改为**串行上传**（`assets/app.js` 里的 `CONCURRENCY = 1`，一次只传一张），
因为同时发起多个上传会让函数并发做多次 base64 编码，
容易超出 CPU 限额而被中断，表现为「网络错误」。调大该值可提速，但有触发限额的风险。

**图片上传了但打不开**
确认 `images` 分支存在且文件确实写入。访问代理回源的是
`raw.githubusercontent.com/<owner>/<repo>/images/<path>`。

**刷新后上传历史没了**
历史存在浏览器 localStorage，**按域名隔离**。换了域名后旧记录读不到，这是浏览器行为，不是故障。

**图标显示为 `cloud_upload` 这样的英文**
Material Icons 字体没加载。确认 `assets/fonts/*.woff2` 能访问，
且字体名与 mdui 期望的一致（`Material Icons` / `Material Icons Outlined`）。

**EdgeOne：`/upload` 返回 404**
函数目录不对 —— EdgeOne 只认 `edge-functions/`。确认部署的是 `main` 分支且该目录存在。

**EdgeOne：`/v2/xxx.png` 返回 404**
访问函数没生效。确认文件名是 `[[default]].js`（不是 `[[vkey]].js`，那是 Cloudflare 的写法）。

**EdgeOne：图片偶发 504**
边缘缓存过期时 EdgeOne 的 `cache.match` 会抛 504，代码已自动删键回源；持续出现就清缓存。

**EdgeOne：「请求体解析失败」**
该运行时未实现 `Request.formData()`。迁到 Cloud Functions（Node.js）可解，见附录 B。

---

## 附录 A：历史 —— 已合并 `edgeone` 分支

早期用两条分支分别放两套平台的实现：`main`（Cloudflare）与 `edgeone`（EdgeOne）。
代价是 340 行的上传函数有两份副本，改一处要改两遍，后来确实漂移出了
注释被删、错误文案不一致、git 历史被整个重命名打断等问题。

现在已合并为单分支：

- 业务逻辑抽到 `lib/upload-core.js` 与 `lib/v2-core.js`，**只有一份**
- 平台差异只剩入口里的常量（`platform`、`maxBytes`）和核心里的两处 `if`
- 前端上限/验证开关改为 `GET /upload` 下发，不再硬编码
- 两套函数目录可以共存，因为平台各自只认自己的目录名

`edgeone` 分支保留作历史，不再更新。若你的 EdgeOne 项目当前指向它，
把分支切到 `main` 即可，函数路径与行为完全一致。

## 附录 B：EdgeOne 升级到 6MB / 解决 siteverify 出站不通

把上传迁到 **Cloud Functions**（Node.js 运行时）能同时解决两件事：
请求 body 从 1MB 提到 **6MB**，且服务端出口与边缘节点不同，
`challenges.cloudflare.com` 连不上时换这里通常就通了。

1. 新建 `cloud-functions/upload.js`：

   ```js
   import { createUploadHandler } from '../lib/upload-core.js';

   export const onRequest = createUploadHandler({
     platform: 'cloudflare', // Node 运行时用标准 fetch，按 Cloudflare 分支处理超时
     maxBytes: Math.floor(5.5 * 1024 * 1024)
   });
   ```

2. 删掉 `edge-functions/upload.js`（避免路由冲突）
3. 前端不用改 —— 上限由 `GET /upload` 下发，会自动变成 5.5MB
4. 验证 Node 运行时的 `request.formData()` 与 `crypto.subtle` 可用（Node 20 有全局 `crypto`，一般没问题）
5. 重新部署

> Cloud Functions 目录是 **`cloud-functions/`**（文件即路由），不是 `node-functions/`。
> 访问代理**继续留在 `edge-functions/`**，边缘缓存不受影响。

> 若迁移后 siteverify 仍连不上，说明是该项目所在区域的出口整体受限，
> 只能停用验证：删掉 `TURNSTILE_SECRET` 环境变量即完全放行（前端也会自动收起验证卡片）。
