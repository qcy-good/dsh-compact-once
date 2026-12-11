# dsh-compact-once

一次压缩：把「剪枝」和「摘要」放进同一次事务，只付一次缓存重建。

## 优势

- **一次事务，一次缓存重建**：剪枝造成的缓存失效被摘要的重写吸收，下一次请求只重建一次缓存，而不是“先剪枝失效、再摘要失效”两次。
- **生产实测**（2026-12-12，`triggerRatio 0.6`）：压缩前 prompt 635,892，压缩后下一次请求 171,318；同一次压缩里 14 条 `compaction/prune` 遮挡 79,152 tokens，随后 `compaction/summary` 遮挡 354,635 tokens / 410 条。60.6% 触发，远低于内置 727,040（69.3%）。
- **组合实测**（`triggerRatio 0.1` 强制触发）：441,918 → 226,498 tokens，约 24 秒完成。
- **保留口径与内置一致**：`retainRatio × (contextWindow − reservedCompletionTokens)`，当前 0.16 → 126,812 tokens，不额外牺牲尾部上下文。
- **抢在内置之前**：`agent/pre-step` 上 `{ prepend: true }`，单步内冲过内置阈值也能先被接住；内置随后看到压力已降，不再剪枝。
- **可观测、可关闭**：`dryRun` 只计算；`debug` 写 `~/.dsh/dsh-compact-once.log`；失败不向 Host 抛错。

## 为什么需要它

DSH 内置的压缩路径在上下文达到压力阈值时，先剪掉超大的工具结果，**只有剪完仍然超阈值才摘要**。如果被剪的结果位于 prompt 前部，剪枝会让缓存从那里失效，紧接着的摘要又重写一遍——一次逻辑压缩付了两次缓存未命中。

本插件在每一步的 **pre-step**（模型请求之前、回合仍打开）完成一次事务：

1. 先剪枝（`toolResultPruner.pruneSession`）；
2. 重新测量，按**官方口径**算出保留尾巴；
3. 对更老的区间做一次 `compactRegion` 摘要。

剪枝造成的缓存失效被摘要的重写吸收，下一次请求只重建一次缓存。

## 触发条件

- 挂钩 `agent/pre-step`，并以 `{ prepend: true }` 抢在 `compaction-basic` 的 pre-step 监听器之前；
- `pressureTokens / contextWindow >= triggerRatio`（默认 0.6）；
- 没有进行中的压缩、冷却已过、存在安全区间；
- 因为先于内置监听器执行，单步内冲过内置阈值的情况也会被本插件接住，内置路径随后看到压力已降，不再剪枝。

## 保留口径（与官方一致）

```
retainTokens = retainRatio × (contextWindow − reservedCompletionTokens)
```

- `retainRatio` 优先读 live `compaction` 服务的配置（当前 0.16）；
- 当前模型示例：窗口 1,048,576、请求 maxTokens 256,000 → 消息预算 792,576 → 保留 **126,812** token；内置阈值 **727,040**；
- 可用 `retainRatio` 或绝对 `retainTokens` 覆盖。

## 配置

| key | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `triggerRatio` | `0.6` | 达到窗口的多少比例时在轮边界触发 |
| `retainRatio` | `null` | `null` 用 live compaction 配置；否则 0.01–0.9 |
| `retainTokens` | `null` | 绝对保留量覆盖 |
| `minTotalTokens` | `100000` | 低于此压力不触发 |
| `cooldownMs` | `60000` | 同一会话两次尝试的最小间隔 |
| `dryRun` | `false` | 只计算并记录，不剪枝、不摘要 |
| `debug` | `false` | 决策写入 `~/.dsh/dsh-compact-once.log` |

## 安全边界

- 所有失败只记录日志，不向 Host 抛错；
- 挂钩的是会被 await 的 `agent/pre-step`，压缩在模型请求之前完成，不额外占用 maintenance；
- `compactRegion` 的工具配对校验发生在摘要之前，边界被拒时向前挪一个节点重试，不会留下半截压缩；
- `dryRun` 不调用剪枝、不调用摘要。

## 安装

```text
dsh plugin add github:qcy-good/dsh-compact-once
```

或作为 profile bundle 用本地路径 / `link:` 安装后在 `cordis.patch.yml` 里启用。
