# 跨设备播放状态同步（SlotSync）

网页端（非 Capacitor 原生壳）通过 [SlotSync](https://github.com/slot-sync/slotsync) 的浏览器 SDK 在多个设备的浏览器之间同步播放队列、当前曲目、进度与播放设置。

## 开启方式

在部署环境里设置：

- `PUBLIC_SLOTSYNC_GATEWAY_URL`：SlotSync 网关地址；留空则不显示同步入口。同源部署可设为 `/`；跨域部署需要在网关 CORS 白名单里放行本站 origin。
- `PUBLIC_SLOTSYNC_CID`：应用在 SlotSync 中的命名空间，默认 `anyun-diary`。同一应用的所有终端用户共用这一个 cid，但各自拥有独立的 OAuth 授权。

回调地址固定为 `当前 origin + SvelteKit base + '/'`（单页应用根路径即可承接 OAuth 回调）。首次登录由 SDK 走 RFC 7591 动态注册 public client；登录/授权确认页由 SlotSync WebUI 提供，anyun-diary 不保存账号或密码。原生 App 壳内不提供同步入口。

## 行为

- **两个 slot**：`queue`（队列、当前下标、模式、随机/去重开关、倍速、历史）与 `progress`（当前曲 id、秒数、播放态、对应的 `queueUpdatedAt`）。
- **不传歌词**：队列只存稳定 catalog 引用（`id/file/opus/title/startAt/duration/monthId/kind`）；各端按 `monthId` 从目录补齐歌词，当前曲缺歌词时懒加载。
- **恢复保持暂停**：应用云端状态时不调用 `play()`，移动端不受自动播放限制；恢复后显示当前曲与进度，等待用户点播放。
- **虚拟进度层**：进度以 `player.progress`（内存状态）为唯一真相，显示、快照与同步都读它；应用远端状态或本地恢复只改虚拟进度，不 `load()`、不 seek 媒体元素，因此被动端不会下载音频，也不会产生媒体事件回写云端。媒体只在用户播放/seek/切歌时落地，落地时再把虚拟进度应用到媒体。
- **单写者**：只有正在播放或最近交互过的设备（默认 60 秒窗口内）写 `queue`/`progress`。只读设备收到远端状态后不会在 `pagehide`/`visibilitychange` 把旧快照写回；`timeupdate` 节流回调只有在设备本身就是写者时才刷新交互窗口。
- **写频**：队列/设置变更去抖 500ms；播放/暂停/seek/切歌立即写 progress；播放中 15s 心跳；`visibilitychange` 隐藏与 `pagehide` 尝试 flush。`progress` 始终带当前 `queueUpdatedAt`，对不上的进度不会被应用。
- **本地外推**：被动端收到远端 `playing: true` 的进度后，按本机时钟以 `playbackRate` 外推进度显示，不依赖心跳实时性；推算到曲目时长即停住，等远端下一次更新或切曲。本地开始播放/seek/切歌后外推取消。
- **启动合并**：登录后读取云端两个 slot。云端有队列时，若本地有未上传的脏标记或本地快照 `updatedAt` 更新，则上传本地；否则采用云端队列与匹配的进度。云端为空时上传本地已有队列。本地快照的 `updatedAt` 随每次本地保存写入。
- **实时跟随**：SDK 订阅两个 slot；本机空闲时应用远端更新（仍保持暂停），本机正在播放/交互时只提示「其他设备已更新」，不打断本地播放。
- **冲突**：用 SDK 的条件写（`putConditional`，`If-Match`/`If-None-Match`）做乐观合并，412 时重读并重新决策，不能写时抛 `ConvergedError` 收敛到已写入的远端值并应用它。合并规则（`slotsync-model.ts` 的 `mergeQueuePayload`/`mergeProgressPayload`）：
  - `queue`：`updatedAt` 大者胜（平手比 `writer`）；败方仍贡献 `played`（去重并集，上限 2000），`cur`/模式/开关只跟胜者，避免被动端改写播放位置。
  - `progress`：远端对应更新的队列则收敛；本地队列更新则写；同队列版本时若当前曲不同则收敛；播放态优先于暂停态，其余比 `updatedAt`（相等收敛远端）。
  - 队列与进度拆 slot，高频写入只落在 `progress`。
- **退出同步**：只清本地 OAuth token/缓存，保留本地播放快照；重新登录后按上面的启动合并规则继续。

## 手动操作

点击顶栏云朵按钮打开同步面板：

- 未登录：登录并开启同步（跳转 SlotSync 授权页）。
- 已登录：上传当前播放状态 / 从云端恢复（保持暂停）/ 退出同步。
- 显示上次同步时间、待同步改动、云端是否已有队列以及错误/提示。

## 依赖与测试

- `@slot-sync/slotsyncjs` 通过 npm 引入（`0.1.0-alpha.0`）。
- `pnpm run test:slotsync`：payload 模型、合并规则、条件写冲突收敛、远端优先恢复、单写者、进度匹配、心跳、失败保留待同步标记，以及播放器侧暂停恢复/引用往返/歌词补齐/触发钩子。
