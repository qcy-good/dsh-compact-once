# dsh-compact-once · 上架状态

> 发版机制（三件套、市场判定、PR/CI、凭据坑）唯一源在容器 `..\docs\发版与市场.md`；本文件只记本插件状态与待办。

## 一、现状

| 项 | 状态 |
|---|---|
| 源码仓库 | `https://github.com/qcy-good/dsh-compact-once`（public，`main`，无 LICENSE 文件；package 标 MIT） |
| 安装态（本机） | `link:C:/Users/Yang/Desktop/DshPlugin/dsh-compact-once` → 市场归为 `linked`，看不到自己的「有新版本」徽标 |
| 安装串（对外） | `dsh plugin --profile web add github:qcy-good/dsh-compact-once` |
| 仓库 topic | `dsh-plugin`、`deepseek-harness` |
| 市场条目 | `data/plugins/qcy-good__dsh-compact-once.yml`（category `usage`），镜像在 `market/` |
| 收录 PR | `#22598`（open；2026-12-12 19:47 +08 提交；2 文件 +12/-0；`check` 绿，`Submission gate` 红在 0.7 天） |
| repo-age 窗口 | 建仓 2026-12-12 05:40 +08；最早可提 2026-12-13 07:40 +08（26h 缓冲）；本 PR 在 14h 时提，早于窗口 |
| 版本说明 | GitHub Release 跟随 `package.json` 的 `version`；当前 v0.1.0（已发） |
| npm | 不发布 |

## 二、卖点（写进市场条目的口径）

- 剪枝+摘要一次事务，只付一次缓存重建，而不是内置路径的两次失效；
- 生产实测（0.6）：635,892 → 171,318 tokens；同次 14 条 prune 遮挡 79,152，summary 遮挡 354,635/410；
- 组合实测（强制 0.1）：441,918 → 226,498 tokens；
- 保留口径与内置一致（16% → 126,812），抢在内置 727,040 之前触发；
- `dryRun`/`debug` 可观测，失败不影响 Host。

## 三、发一版摘要

改 `package.json` 的 `version` → 推 `main` → 建同名 Release（tag `v<version>`，正文写人话）。脚本、40 位 sha、4 KB 上限、24 小时生效延迟都在 `..\docs\发版与市场.md` 第 2 节；本插件 `-Release` 只打本地 tag，推送需手动。

## 四、本插件相关文件

| 文件 | 作用 |
|---|---|
| `market/qcy-good__dsh-compact-once.yml` | 上游条目副本（与上游一致，不带注释） |
| `../docs/market/dsh-compact-once.md` | 市场 PR 正文草稿（容器统一存放） |
| `PUBLISHING.md` | 本文件 |
| `icon.svg` / `assets/` | 暂无；市场 tile 用默认，后续可补 GitHub 托管位图 |

## 五、待办

- `#22598` 已在途：不重开、不推空提交；等 `regate` 队列。2026-12-14 实测前面有 120 个更老的同类年龄红卡，每 6 小时一轮、每轮最多 20 个（实际 13 个），预计 1.5–2.3 天轮到；合并后市场数据最长 24 小时生效。
- 下次新插件按 `..\docs\发版与市场.md` 第 3.0/10.0 节排期：决定上架当天建公开仓，`created_at` 满 26 小时后再提 PR，首轮即绿，不依赖 `regate`。
- 图标/截图可选，补的时候市场 tile 用 `icon:`，必须是 GitHub 托管的 png/jpg/webp，不收 svg。
