# 品牌图：运行时抓取，不进构建产物

头像与直播间封面属于**运行时数据**，不属于源码或静态资源。构建产物里不再包含任何品牌图。默认直接从权威源（直播间的房间封面与主播头像）在运行时取图；`/brand/` 与存储副本只作为兜底。

## 部署形态与取图路径

品牌图优先使用 `/api/live` 返回的权威直播源 URL（房间封面 / 主播头像），其次才是显式 `PUBLIC_BRAND_BASE`，最后是数据后端同源的 `/brand/<file>` 路由。权威源由服务端只解析 URL、不代理字节；页面 `<img>` 直连并带 `referrerpolicy="no-referrer"`（B 站图片 CDN 有 Referer 防盗链：带 Referer 403，不带 200）。

| 形态 | 构建 | 运行时基址 | 更新图片要做什么 |
| --- | --- | --- | --- |
| Web（adapter-node / adapter-vercel） | 普通 `pnpm run build` | ① `PUBLIC_BRAND_BASE`（**服务端运行时环境变量**，改完重启进程即可）② 未设置时同源 `/brand/` | 对 ① 只替换 CDN/对象存储里的图片；对 ② 跑 `pnpm run brand:publish` 写入存储。都不需要重新构建或部署应用代码。 |
| Capacitor（adapter-static，`cap/`） | `DEPLOY_TARGET=capacitor pnpm run build` | `PUBLIC_BRAND_BASE` 在静态构建时被内联进 `/_app/env.js`，上架后不能改；App 内实际走用户配置的数据后端：`<backend>/brand/` | 替换后端存储里的 `brand/` 图片即可，App 不需要重新打包；换后端地址在 App 的设置 sheet 里完成。 |

要点：

- Web 的 `PUBLIC_BRAND_BASE` 是 `$env/dynamic/public`，属于运行时配置；Capacitor 没有服务端，静态构建把该值固化成构建期常量。因此原生 App 不把 `PUBLIC_BRAND_BASE` 当作运行时开关，只把它当“构建时想钉死一个 CDN”的可选项。
- Capacitor 静态壳里没有同源 `/brand/` 路由；未配置后端时品牌图取 `/brand/` 会 404，按下方降级规则显示占位，不影响其余功能。用户配置后端后，`BrandImage` 的 `src` 变为 `<backend>/brand/<file>`，组件会重置失败计数并重新发起请求。
- 跨域图片不需要 CORS 响应头（`<img>` 不带 `crossorigin`），任何能匿名 GET 图片的公开源都可用；权威源的防盗链由 `referrerpolicy="no-referrer"` 解决，不需要服务端代理。
- 直播接口不可用或字段为空时，才回落到 `PUBLIC_BRAND_BASE` / `<backend>/brand/` / 同源 `/brand/`。

## 源文件与目录

- 仓库只保留 `assets/brand/cover.jpg` 作为封面兜底/发布输入（git 跟踪）。
- **头像主图不再入库**。`assets/brand/avatar.png` 已删除；需要时由构建机按权威源抓取到 `.cache/brand/avatar.png`（gitignore）。
- `static/` 下没有任何品牌图；`pnpm run build` 的产物（`build/client`、`cap/`）里也不会有。
- `static/design-variants.html` 是开发用的配色选型文档页，不是品牌资产，保持原样、不参与品牌图发布。

## iOS AppIcon（bundle 内容）

- AppIcon 不是运行时图片：iOS 要求 1024×1024 无透明 RGB PNG 在 app bundle 内，不能从网络动态替换；`setAlternateIconName` 也只能切换已打包的 alternate icon，新增图案仍需重新发版。
- `pnpm run icons` 的流程：
  1. 用 `PUBLIC_LIVE_ROOM_ID`（或 `BRAND_AVATAR_URL`）解析权威主播头像；
  2. 抓取头像**原图**，由 sharp 居中缩放/裁切并去 alpha，归一为 **1024×1024 RGB PNG**（B 站源图常为 512，CDN 的 `@1024w` 处理参数不会放大，故不依赖 CDN 缩放）；
  3. 写入 gitignore 的 `.cache/brand/avatar.png`，再复制到 `ios/.../AppIcon-512@2x.png`。
- **乐观缓存**：缓存有效时不联网（本地/离线构建可用）；缓存缺失才抓取；`BRAND_ICON_REFRESH=1` 强制刷新，但抓取失败仍回退到有效缓存。没有缓存又没有 `PUBLIC_LIVE_ROOM_ID` / `BRAND_AVATAR_URL` 时 `pnpm run icons` 明确失败，不会悄悄用过时副本。
- 构建前置按目标分流：普通 Web 构建不跑图标；`DEPLOY_TARGET=capacitor` 的构建会自动执行 `pnpm run icons`（也可显式单独运行）。发布机需有房间号或有效缓存。
- 缓存清理：`pnpm run clean` 删除 `build/`、`cap/`、`.svelte-kit/`、`.cache/`（含头像缓存）、`.publish-cache/` 与 `static/native-lyrics.json`；源文件与 `node_modules` 不受影响。

## 基址解析（优先级从高到低）

1. `/api/live` 返回的权威直播源：`cover`（房间封面）、`avatar`（主播头像）。可用时直接使用，不经过本服务。
2. `PUBLIC_BRAND_BASE`（`$env/dynamic/public`）：绝对 `http(s)` URL 或同源路径（如 `/assets/brand`）。指向公开 CDN / 对象存储公开域名时用它。
3. 数据后端基址同源：`<数据后端基址>/brand/`。Web 端数据后端即页面同源，原生 App 用用户已配置的后端，品牌图跟着走同一源。
4. 同源 `/brand/` 兜底。

非法值（协议相对 `//host`、相对路径、查询串/hash、URL 内嵌凭据、非 http(s)）一律视为未设置，向后回落，不抛错。实现在 `src/lib/brand.ts`（纯函数，单测覆盖），运行时取值在 `src/lib/brand-runtime.ts`。

## 同源端点与存储

- `GET /brand/<file>`：文件名白名单 `avatar.png` / `cover.jpg`，由 `src/lib/server/brand.mjs` 按当前存储适配器（local / blob / s3）读取 `brand/<file>` 键，回 `content-type` + `content-length` + `etag`，`cache-control: public, max-age=600, must-revalidate`。
- 存储白名单 `validKey` 只放行这两个键；其余 `brand/*` 仍是非法键。
- 浏览器拿到的永远是应用同源 URL（或 `PUBLIC_BRAND_BASE`），**不拿存储地址、签名或凭据**。dev 的对象服务只允许签名读，因此品牌图由服务端读字节回传；生产若允许匿名直读/CDN，把 `PUBLIC_BRAND_BASE` 指过去即可，不需要改代码。

## `crossorigin` 与 CORS

`<img>` **不带** `crossorigin`：品牌图纯展示，没有 canvas 像素读取、没有 `preload`/`decode` 的 CORS 需求。跨域取图在不带 `crossorigin` 时只需常规图片请求权限（无 CORS 头也能显示），因此不必为品牌图给存储/CDN 开 CORS。

**将来若要从图片读像素**（`canvas.drawImage` + `getImageData`、`createImageBitmap` + 导出、WebGL 贴图取样等），浏览器会按 CORS 校验：届时必须由品牌源返回 `Access-Control-Allow-Origin`（且 `<img>` 加 `crossorigin`），否则画布被污染、读取抛错。这是源站/存储侧配置，不是本仓库能代劳的，届时再单独评估。

## 发布

```bash
# 默认：头像读 .cache/brand/avatar.png，封面读 assets/brand/cover.jpg
# brand:publish 会先 best-effort 同步头像缓存（强制抓权威源，失败回退已有缓存），再
# 写入当前环境配置的存储（CATALOG_STORAGE=local|blob|s3）。无缓存且抓不到时由文件层报错。
pnpm run brand:publish
# 指定其他目录（目录内需同时有 avatar.png 与 cover.jpg，不触发自动同步）
pnpm run brand:publish -- --dir /path/to/brand
```

- 键固定为 `brand/avatar.png`、`brand/cover.jpg`；S3 下即 `<S3_PREFIX>/brand/...`，dev 环境（S3_PREFIX 为空）落在桶根 `brand/` 前缀。
- 与数据发布同一纪律：先校验 PNG/JPEG 文件头，只写内容变化的键，**写后复读摘要校验**，不一致即中止、不自动重试。
- ACL/可见性沿用现有对象口径（不额外设 per-object ACL；公开与否由桶策略/CDN 决定）。**浏览器不直连对象端点**，所以 dev 不需要为品牌图放开匿名读。

## 加载失败降级

`src/lib/components/BrandImage.svelte`：失败后附 `?retry=1` 重试**一次**，仍失败则换成 `role="img"` 的占位块（保留 `alt`/`aria-label`，如头像显示「安」），**不再发起请求**——没有重试风暴，也没有 JS 未捕获异常。浏览器自身对被 abort/404 的资源仍会打一条网络日志，这是浏览器行为，不是应用报错。

`src` 在挂载后变化时（Capacitor 里先无后端、随后配置后端），组件会把尝试计数归零，按新源重新加载；不会因为旧源已经失败到上限而永久停在占位。

## 验证

- `pnpm run test:brand`：基址优先级与规范化、URL 拼接与文件名白名单、重试一次后降级、存储键白名单、发布/复读/幂等/非法字节；同时跑 `test-app-icon-source`（CDN 1024 PNG 转换、乐观缓存、刷新失败回退、无效图拒绝）。
- `pnpm run test:brand:cors`（需 Chromium + `ws`）：真正的跨源回归。脚本自己起页面源与图片源（图片源**不返回** `Access-Control-Allow-Origin`），验证：
  - 两张图都从 `PUBLIC_BRAND_BASE` 指定的独立源解码渲染，`src` 的 origin 等于图片源、`<img>` 不带 `crossorigin`；
  - 只替换图片源字节、同一份 `build/` 与同一个应用进程下重新加载即生效；
  - 图片源 404 时两张图都降级为占位，每张最多两次请求、占位后不再请求；
  - 模拟 Capacitor 平台（`globalThis.CapacitorCustomPlatform`）：未配置后端时占位，在后台地址 sheet 里配置后端后品牌图切到 `<backend>/brand/` 并真实渲染。这是 Chromium 模拟，不是真机；Linux 上不编译/运行 iOS。

  运行示例：

  ```bash
  CHROMIUM_PATH=/path/to/chrome \
  WS_MODULE=file:///path/to/ws/index.js \
  pnpm run test:brand:cors
  ```

  脚本默认先以 `PUBLIC_LIVE_ROOM_ID=1` 构建（封面所在的直播间区块是构建期开关）；`BRAND_TEST_SKIP_BUILD=1` 可复用现有 `build/`。
- `pnpm run test:heatmap`：热力域计算（见下）。
- 浏览器实测（需 Chromium + `ws`）：`CHROMIUM_PATH=... WS_MODULE=... node scripts/test-brand-heatmap-browser.mjs`，截图落在 agent artifacts 目录。用原生 CDP 而非 playwright（本机 playwright-core 副本的 selector 引擎在实测中不可用）。