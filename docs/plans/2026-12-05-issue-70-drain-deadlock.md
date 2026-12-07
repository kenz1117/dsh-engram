# #70 收尾竞态：在飞登记簿 drain 与宿主关停互相等待

> 状态：**已实现（0.13.19，方案 A+B）**。复现与机制部分是 0.13.18 发布后的实测记录。
> 撰写日期：2026-12-05 ｜ 实现日期：2026-12-08 ｜ 关联 issue：#70（headless 末轮摄取 `ERR_INVALID_STATE`）、#71（已单独验证通过）

## 一句话

0.13.18 为 #70 加的「卸载前先 drain 在飞摄取」在真实 headless 里把**部分丢失**变成了**彻底丢失**：末轮记忆正文没写、done 键没有、连可重放的 pending 键也没有。

## 实测（真实 headless DSH + 本地 mock LLM 端点）

实验条件：

| 维度 | 取值 |
| --- | --- |
| 宿主 | `@deepseek-ai/dsh@0.2.3-alpha.2`（npm 安装，报告人同版本） |
| LLM | 本地 mock，实现 DeepSeek Messages（Anthropic SSE）协议；零 API 成本、延迟可控 |
| 插件 | 对照组 = npm 上未改动的 0.13.17；实验组 = npm 上未改动的 0.13.18 |
| 隔离 | 各自独立 `DSH_HOME` + 显式 `dbDir`（插件的 `dbDir` 显式配置时不收编 `~/.dsh/engram`） |

结果：

| 观测项 | 0.13.17 | 0.13.18 |
| --- | --- | --- |
| dispose 时事件快照 | 23 events（含 `turn/start`） | 21 events ✓ |
| 辅助 LLM 调用 | 发出、收到响应 | 发出、收到响应（客户端未断流） |
| 末轮记忆正文 | **写入**（nodes=2） | **没写**（nodes=0） |
| `ingest-done` 键 | **缺失** | **缺失** |
| `ingest-pending` 键 | 写入（逐会话堆积） | **没有**（进程被强杀，来不及落） |
| 报错 | `statement has been finalized` ×2（末轮 + 重放） | 无（进程被强杀） |
| 进程退出时刻 | dispose 后 +1.55s | dispose 后 **+5.00s**（宿主关停宽限期到点强杀） |

对照组逐字复现了报告人的症状：正文写进去了，`op_log` 只有 `ingest-pending` 没有 `ingest-done`，下个会话重放再失败一次。

## 机制

0.13.18 的清理器顺序是「先 `ingests.drain(5s)` → 再 `closeStores()`」，而 drain 等的是「末轮摄取 settle」。可这个 settle 依赖会话日志投递与卸载收尾——**恰恰是 drain 自己在阻塞的那件事**：

```
宿主关停 → 树卸载 → 插件清理器：drain(等摄取 settle) ┐
                                     ↑ 等             │ 互相等待
              会话日志投递 / 卸载收尾 ─┘                ↓
                                        摄取 settle（迟迟不来）
```

于是 drain 吃满 5s 上限，宿主同一时刻的关停宽限期也到点，`process.exit` 把整轮摄取腰斩。后果比 0.13.17 更糟：0.13.17 至少把正文写进去了、还留下 pending 可重放；0.13.18 三样全丢。

**反向验证**：把 drain 超时改成 0（等于不等），0.13.18 立刻退回 0.13.17 的行为（正文写入 + pending + `statement has been finalized`）——差别来自 drain，不是摄取代码路径。

**CHANGELOG 里承诺的兜底不成立**：「超时照旧关库，没写完 done 的末轮摄取仍留 pending，由下个会话重放补做」——被强杀时 pending 也来不及写（pending 只在失败分支才落），重放链根本起不来。

## 候选修法

### 方案 A（主推）：先落 pending，再干活

末轮摄取在**发出辅助 LLM 调用之前**就把 `(sessionId, turn)` 的 pending 键写进 `op_log`，成功后再写 done 键并清掉 pending。

- 猝死（宿主强杀、断电、OOM）后一定留有可重放的凭据——把「彻底丢失」降级为「下个会话补做」，与 drain 修不修无关都成立。
- 代价：每次成功摄取多两行审计写（pending → done → 清 pending）。审计表本来就是追加日志，量级可忽略。
- 幂等性已具备：`replayPendingIngests` 见到 done 键会清掉 pending（`src/ingest/hook.ts` 的重放分支），不会重复摄取。

### 方案 B：drain 的预算必须严格小于宿主的关停宽限期

宿主 `PROCESS_SHUTDOWN_TIMEOUT_MS = 5s`，插件 `FINAL_INGEST_TIMEOUT_MS = 5s`——两边同时到点，宿主必然先赢，drain 永远等不到结果。要么把 drain 上限降到 2~3s（让「关库 → 摄取失败 → 落 pending」这条路走完），要么在 drain 超时前先落 pending（回到方案 A）。

### 方案 C：审计失败降级为告警

报告人的第 2 条建议：done 键写失败不应让摄取整体判失败——正文已经入库，done 键只是幂等凭据。写 done 键失败时降级为告警 + pending，重放路径按内容相似度兜底（现有防回声室逻辑已能合并重复内容）。

### 建议组合

**A + B**：A 保证「任何猝死都有兜底」，B 保证「drain 不会和宿主抢同一秒」。C 可以留到下一批。

## 0.13.19 实现记录（2026-12-08）

按 A+B 落地后，用本文件记录的真实 headless 装置（mock LLM + 隔离 `DSH_HOME` + 显式 `dbDir`）复测，又发现并补上三个缺口：

- **C · done 键落库前重解析审计连接**：drain 超时关库后，摄取开头捕获的 auditStore 句柄已 finalize——正文写入走逐候选 `resolveStore`（每次重解析，拿到重开后的新连接）能落盘，done 键若仍用旧句柄就撞 `statement has been finalized`，把「实际已成功」误判成失败。`ingestPreviousTurn` 末尾改为 `openAuditStore()` 重新解析（未关库时返回同一缓存连接，行为不变）。
- **D · 摘要移出在飞登记簿**：摘要挂在摄取链的 `.then` 上、随摄取一起被 drain 等待——摄取 ~1.6s + 摘要 ~1.5s 就越过 3s 预算，drain 白白超时。drain 保护的是「正文 + 审计键」这条可恢复性不变量；摘要无恢复路（丢了只影响组头展示），改回 fire-and-forget。
- **E · 重放出队前重解析连接**：与 C 同类——replay 单键（LLM + 嵌入冷启动）可横跨关库，`clearAudit` 用迭代开头捕获的句柄撞 finalized，pending 被白留到下个会话。三处出队点改为出队前 `openStore()` 重解析。

复测结果（全部 exit 0 干净退出，无一被宿主强杀）：

| 场景 | 慢 LLM（8s，跨关停）→ 快 LLM（200ms）补做 | 正常 LLM（1.5s + 嵌入冷启动） |
| --- | --- | --- |
| op_log 终态 | pending → 重放后 done ×2，**pending 清零** | done=1，**pending 无残留**（成功即收回） |
| 正文 nodes | 0 → 1（重放补上） | 1 |
| 退出 | 3s 干净退出（不再 5s 强杀） | drain 超时告警 1 条（嵌入冷启动越预算），C 补丁下 done 照落 |

未复测项：Windows 11 + 真实 provider（请报告人复测）；方案 C（done 与正文同事务 / 审计失败降级告警）仍留待下一批。

## 影响面

- 改动集中在 `src/ingest/hook.ts`（`ingestFinalTurn` / `markPendingIngest`）与 `src/index.ts`（清理器的 drain 预算）。
- 审计语义变化：pending 键的语义从「失败过，等补做」扩展为「已承诺要做」——面板与审计视图的口径需要同步（`docs/config-reference.md` / 面板文案）。
- 存量库无需迁移：pending 键是 op_log 里的追加行，重放逻辑对「有 done 的 pending」已经会自行清理。

## 验证清单

1. `npx vitest run tests/ingest-drain-deadlock.spec.ts` —— 默认模式绿（刻画现状）；`ENGRAM_STRICT_PENDING=1` 应由红转绿（修好方案 A 后）。
2. `npx vitest run tests/composition.spec.ts` —— 现有 #70 用例（`卸载前等在飞末轮摄取收尾`）不能回退。
3. 真实 headless 复测（本机可复现的实验装置）：本地 mock LLM 端点 + 隔离 `DSH_HOME` + 显式 `dbDir`，跑两次会话，断言第二次会话不再出现「重放失败」，且 `op_log` 最终只剩 done 键、不再有 pending。
4. 报告人环境复测：Windows 11 + 真实 provider，确认末轮记忆落库且 done 键齐全。

## 已知局限

- 宿主用的是 npm 的 0.2.3-alpha.2；报告人用的是源码构建 commit `68c7a6f`，时序可能略有差异。
- LLM 是协议一致的本地 mock，不是真实模型的延迟分布。
- 未在真实 DeepSeek API 上复测（零成本考虑）。

## 复现装置（尚未搬进仓库）

实验脚本目前放在 `/tmp/dsh-repro/`：

- `mock-llm.mjs` —— DeepSeek Messages（SSE）协议 mock 端点，可控首字节延迟；
- `home-0.13.17/` 与 `home-0.13.18/` —— 两套隔离 profile（`cordis.patch.yml` 里显式 `dbDir` + `hfEndpoint` + `embedder.localModel`）；
- `plugin-debug18/` —— 给 0.13.18 打的时序插桩副本（dispose / drain / closeStores / 进程退出时刻）。

建议把它整理成 `scripts/repro-issue70/` + 一条 `pnpm repro:issue70` 命令，让「对照 0.13.17 与 0.13.18」变成随时可跑的门禁，而不是一次性手工实验。
