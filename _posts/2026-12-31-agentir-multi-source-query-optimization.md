---
title: "AgentIR：1.2 亿行数据上的多 Agent、多数据源查询优化实验"
date: 2026-12-31 18:30:00 +0800
categories:
  - Agents
  - Databases
tags:
  - Agent
  - AgentIR
  - Multi-Agent
  - Multi-Source
  - Trino
  - PostgreSQL
  - ClickHouse
  - ZeroTier
excerpt: "在 1.2 亿行 PostgreSQL 与 ClickHouse 数据上，用 Trino Direct 作为强基线，验证 AgentIR 的跨 Agent 查询合并、跨源 Join 前预聚合、共享片段物化、在线合并窗口、权限门禁和 LLM 规划成本。"
---

上一篇[SQL、SQL AST 与 Operator Plan 对照实验]({% post_url 2026-12-29-agent-ql-sql-ast-operator-evaluation %})得到的是一个偏负面的结论：对普通关系查询，让模型直接生成冗长的 AST 或 Operator Plan，并没有提供比 SQL 更多的信息。

这次换了一个角度：**保留 SQL 和成熟执行器，把 AgentIR 放到多 Agent、多数据源的工作负载层。** 它不要求模型输出新的查询语言，而是试图回答下面几个问题：

- 多个 Agent 重复扫描同一跨源数据时，能不能合并查询或共享中间结果？
- 主查询通过 Trino 直接连接 PostgreSQL 和 ClickHouse，显式预聚合还能带来多少增量？
- Agent 请求陆续到达时，多长的合并窗口才划算？
- 源端物化、缓存和查询计划复用时，如何防止越权与过期数据？
- LLM 做策略规划所增加的成本，能否被数据库侧收益覆盖？

这篇文章记录完整的实验配置、E1-E9 的结果、代表性 SQL 改写和输出样例。先给结论：

1. **跨 Agent 查询合并是当前最明确的收益**：4 条兼容跨源查询合并成 1 条，耗时加速约 `3.48-3.84x`。
2. **共享源片段物化也有显著收益**：计入物化、建索引和 `ANALYZE` 后，总耗时加速 `2.80x`。
3. **短在线等待窗口可行**：150 ms 窗口把 4 个 Agent 请求的 Makespan 从 `6.17 s` 降到 `3.87 s`，接近离线 Oracle Batch 的 `3.75 s`。
4. **单查询显式预聚合节省资源，但不稳定降低本机延迟**：处理行数、Exchange 和 CPU 都下降，端到端延迟大多仍在 `0.92-1.01x`。
5. 在同一台机器上再加一个 Trino Worker 反而慢约 `11%`；让 DeepSeek 输出结构化规划，Token 增至 `2.34x`，API 延迟增至 `2.43x`。

因此，这组实验支持的定位不是“AgentIR 替代 SQL”，而是：**成熟联邦引擎之上，针对 Agent 工作负载的跨请求优化与治理层。**

## 实验架构

从 E3 开始，实验全部在 ZeroTier 连接的 Linux 节点上完成。PostgreSQL 和 ClickHouse 以 Docker 容器运行，Trino 通过两个 Catalog 直接访问源表；协调脚本、SQL 执行、中间结果和校验都留在 Linux 节点，没有把原始表拉到本机 DuckDB。

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/agentir-multisource-architecture.svg' | relative_url }}" alt="Agent 请求经过 AgentIR 工作负载层、Trino 联邦执行器和 PostgreSQL、ClickHouse 两个数据源，并受权限与快照门禁控制">
  </div>
  <figcaption>图 1：AgentIR 保留 SQL 与 Trino 作为执行接口，在请求进入引擎前做兼容性分析、查询合并、等价预聚合、共享片段和策略门禁。</figcaption>
</figure>

这里的 `Trino Direct` 是强基线。Trino 已经能够做 Filter/Projection Pushdown、动态过滤、ClickHouse 聚合下推和分布式 Join。AgentIR 的增量必须发生在这些原生能力之上，而不是把“支持跨源查询”本身当作贡献。

## 基线方法与对照设计

“自动化系统比一个手工接口快”没有太大意义。这组实验为每个问题单独选择基线，并尽量只改变一个因素。E1、E2 使用的是 DuckDB，E3-E9 使用 Trino；它们不能放在同一张绝对性能排行榜里，只能分别回答各自的设计问题。

<div class="table-scroll" markdown="1">

| 实验 | 基线方法 | 对照方法 | 这组对比回答什么 |
| --- | --- | --- | --- |
| E1 | `independent`：16 个逻辑 Agent 的 64 条 SQL 按原顺序逐条执行，每条查询独立扫描数据源，不共享结果或中间计划 | `cache`：按规范化 SQL 缓存精确结果；`reuse`：把同一过滤条件的公共子计划物化为临时表；`full`：在复用前先把兼容指标融合为一条 SQL | 同一数据源内的 Agent 查询有多大复用空间，物化与融合分别在什么时候值得 |
| E2 | `full_ship`：通过 ZeroTier 把 PostgreSQL 和 ClickHouse 全表作为 CSV 拉到本机 DuckDB | `pushdown`：源端做过滤和投影；`partial_agg`：可分解查询在源端按 Join Key 聚合；`adaptive`：按静态行数估计在 Pushdown 与 Partial Aggregate 间选择 | 跨网络 Data Shipping、下推和部分聚合对传输量的影响；这是历史架构基线 |
| E3 | `trino_direct`：把完整跨源 SQL 直接提交 Trino，由 Trino 自行完成过滤、列裁剪、动态过滤、Join 和聚合 | `agentir_partial`：AgentIR 在跨源 Join 前插入严格等价的局部聚合；不可等价改写的查询回退到 Direct | 在成熟 Trino 优化器之上，显式的跨源 Join 前聚合还能节省多少资源、改变多少延迟 |
| E4 | `independent_direct`：每组 4 个 Agent 的 4 条 SQL 逐条提交 Trino，共 4 次查询 | 先比较 `merged_direct`（合成 1 条 Direct SQL），再比较 `agentir_merged_partial`（1 条 SQL 加等价格式预聚合） | 把“跨请求查询合并”与“语义预聚合”拆开，确定收益究竟来自哪里 |
| E5 | `independent_direct`：3 条共享过滤的查询分别提交 Trino，重复扫描源表和跨源 Join | `shared_source_fragments`：在 PostgreSQL 与 ClickHouse 内各物化一次局部聚合表，3 条最终 SQL 复用；物化、建索引和 `ANALYZE` 都计入总耗时 | 多次查询共享同一源片段时，显式物化能否覆盖写入成本 |
| E6 | `immediate_concurrent`：4 个请求在各自到达时刻立即提交独立 Trino 查询 | `window_50/100/150ms`：首条请求启动等待窗口，合并窗口内到达的兼容查询；`oracle_batch`：假设所有请求在开始时已知，直接执行 1 条查询 | 在线场景中等待多久能换来查询合并收益，以及距离离线上界还有多少差距 |
| E7 | 使用 E3 的单节点 Trino 结果：只有 1 个 active Coordinator 节点 | 在同一 Linux 主机增加第二个 active Worker，形成 Coordinator + Worker 两节点 | 增加活动 Trino 进程是否改善延迟；它没有增加物理机器或独立存储 |
| E8 | 不安全键设计（反事实基线）：缓存键只包含 SQL `template_id`，忽略租户、策略范围和快照 | 策略感知缓存：键包含 `template_id + tenant + policy_scope + snapshot`，并叠加 TTL | 跨 Agent 复用是否会把另一个租户、区域策略或旧快照的数据错误返回 |
| E9 | `direct_sql`：DeepSeek 读取 Schema 和问题，直接返回一条跨源 Trino SQL | `agentir_plan`：DeepSeek 返回 JSON，其中包含 `strategy` 与 SQL；只有严格等价时选择 `partial_aggregate` | 结构化策略规划能否提高正确率，以及它增加的 Token 和延迟是否值得 |

</div>

### 关键控制

- E1-E7 的正式运行都把每个策略结果与同组基线结果逐行比较。性能数字只统计结果正确的执行。
- E1、E2、E3、E4 和 E5 会在不同重复轮次旋转策略执行顺序，避免固定先跑某个策略造成的热缓存偏差；E6 和 E9 保持预先定义的顺序，因此它们的结果更依赖具体测量过程。
- E3 的对照组不是“数据库不做任何优化”，而是完整的 Trino Direct 计划。它已经包含 Connector 下推、动态过滤、Hash Exchange、分区 Join 和部分聚合。
- E4 的三组条件是逐层递进的：先固定 Direct 语义，只从 4 条查询合并成 1 条；再固定 1 条 SQL，只加入等价格式预聚合。这样可以区分合并收益与预聚合收益。
- E5 的计时边界比 E3 更宽，它把物化表的创建、索引、统计信息和最终查询全部算入。只有这样，才能避免把准备工作藏在计时之外。
- E6 的等待时间计入 Agent 延迟和 Makespan。150 ms 窗口取得收益，必须是在把等待本身算作成本之后。
- E7 的两节点结果与 E3 单节点单独测量相加值比较，不是交替进行的严格 paired run。这个差异需要在解释约 `11%` 退化时保留。

## 查询如何经 Trino 下发到数据源

E3-E9 中，AgentIR 不直接连接 PostgreSQL 或 ClickHouse。它只生成、合并或改写 SQL，然后由实验客户端交给 Trino。Trino 再决定哪些表达式可以交给 Connector，哪些算子必须回到 Trino 的 Stage 中执行。

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/agentir-trino-query-flow.svg' | relative_url }}" alt="SQL 经 Trino Coordinator 规划后，通过 PostgreSQL 和 ClickHouse Connector 读取源端结果，并在 Trino Fragment 中完成 Exchange、Join 和聚合的详细流程">
  </div>
  <figcaption>图 2：AgentIR 先决定直送、合并或 Partial SQL，再交由 Trino 规划执行。Trino Direct 与 AgentIR Partial 最终都返回相同的 5 行结果；区别在于经过跨源 Join 的数据形态和数量。E5 的显式源表物化与 E7 的同机第二 Worker 是额外处理，在图底部单独标注。</figcaption>
</figure>

### 优化职责边界

这套系统有两层优化器，但它们看到的范围不同：

```text
多个 Agent 在不同时间提交的请求
                ↓
AgentIR：工作负载级语义优化
  识别重复工作 → 合并 / 改写 / 等待批处理 / 缓存 / 源端物化
                ↓
语义等价的 SQL 集合，或准备好的源端聚合表
                ↓
Trino：单查询级物理优化与执行
  绑定 → 代价规划 → Connector 下推 → Exchange / Join / 聚合 → 调度
```

AgentIR 相当于先做了一部分“优化”，但它优化的主要不是 Trino 内部的物理执行计划，而是**Trino 收到 SQL 之前的问题形态**。它改变的是提交几条 SQL、SQL 是否在 Join 前聚合、请求何时执行、哪些结果可以复用，以及是否需要提前物化数据。Trino 收到 SQL 后，仍会独立完成自己的语法分析、代价选择、Connector 下推和分布式执行。

<div class="table-scroll" markdown="1">

| 环节 | AgentIR 在实验中负责 | Trino 在实验中负责 |
| --- | --- | --- |
| 请求视野 | 同时看到多个 Agent、多个查询和到达时间；识别重复 SQL、公共过滤、公共 Join 和兼容指标 | 只看到当前提交的一条 SQL，不知道其他 Agent 是否查询了相同数据 |
| 语义改写 | 把 4 条兼容 SQL 合并成 1 条；把 `COUNT/SUM` 重构为 Join 前局部聚合；不能证明等价时回退 Direct | 对收到的 SQL 做语法解析、表列绑定、逻辑改写和代价规划；不会主动跨两个独立请求合并 |
| 请求调度 | E6 中维护等待窗口，把窗口内请求合并成批；决定先执行哪组 SQL | 在同一查询内部划分 Fragment、Stage、Task 和 Split，并把它们调度到 active 节点 |
| 数据准备 | E5 中协调 PostgreSQL/ClickHouse 创建共享聚合表，再把物化成本纳入总耗时 | 通过 Catalog 读取准备好的物化表，并完成最终跨源 Join 和结果输出 |
| 源端下推 | 用显式 CTE 或 SQL 结构把可分解聚合放到跨源 Join 之前，影响 Trino 的搜索空间 | 判断 Connector 支持哪些 Pushdown，生成真正发往源端的条件、列裁剪和可下推聚合 |
| Join 与 Exchange | 改变进入 Join 前的数据形态和数量，例如把明细配对压缩为 `count/sum` | 选择并执行 Hash Exchange、动态过滤、分区 Join、partial/final aggregate、排序和 Limit |
| 缓存与治理 | 按租户、策略范围、快照和 TTL 管理跨请求复用；决定查询是否真的需要重新提交 Trino | 执行未命中的 SQL；本实验的 Trino 基线不承担跨 Agent 的租户级策略缓存 |
| 结果校验 | 客户端规范化结果、与 Oracle/Direct 比较并计算哈希，决定实验运行是否计为正确 | 返回结果页和统计信息，不负责判断某个 Agent 改写是否与另一个 Agent 的结果等价 |

</div>

### AgentIR 具体做了哪些工作

在本次实验中，AgentIR 是一个**受控工作负载优化原型**，已经实现的工作包括：

1. **识别重复工作**：E1 按规范化 SQL 找精确重复，按过滤条件找公共子计划，按分组和指标找可融合查询；E4 找共享同一跨源过滤、Join 和 region 分组的 4 个兼容指标。
2. **合并跨 Agent 查询**：把 `pair_count`、`pair_score_sum`、`average_pair_score` 和 `matched_customers` 合成一条 SQL，使 Trino 只扫描一次、Join 一次。
3. **改写 Join 前聚合**：判断 `COUNT`、`SUM` 与 Join 的乘法展开是否等价，生成按 `customer_id` 聚合的 CTE SQL；如果查询必须保留 `order_id`、`event_id` 等明细，则回退 Direct。
4. **在线批处理**：E6 从第一条请求到达开始计时，在 50/100/150 ms 窗口内收集兼容查询，再拼成一条合并 SQL 交给 Trino。
5. **共享片段物化**：E5 协调两个源数据库各物化一次局部聚合表，让三条最终查询复用，并把建表、索引和 `ANALYZE` 全部计入成本。
6. **策略缓存和授权门禁**：E8 以 `template_id + tenant + policy_scope + snapshot` 和 TTL 判断能否复用，避免只按模板命中导致跨租户或旧快照返回。
7. **LLM 规划**：E9 让 DeepSeek 在 `direct` 与 `partial_aggregate` 之间做选择，并生成对应 SQL；模型不直接执行数据，最终仍由实验客户端提交 Trino。

这些工作都属于**跨请求或跨阶段的决策**。当一个请求单独到达时，Trino 看不到这些额外信息。

### Trino 具体做了哪些优化

Trino 是一个完整的联邦查询引擎。即使 AgentIR 只提交一条普通 SQL，Trino 仍会完成：

1. **解析、绑定与类型检查**：解析 SQL，通过两个 Catalog 和 Connector 元数据解析表、列、类型、函数和分区。
2. **逻辑与代价优化**：重排过滤条件、传播谓词、消除无用列和表达式；在 Connector 提供统计信息时，使用代价模型选择 Join 顺序、分区 Join 或 Broadcast Join 等分布方式。
3. **通用 Pushdown 框架**：根据 Connector 能力把可执行的表达式、过滤、投影以及特定聚合下推。能力因 Connector 而异，不能假设所有数据库都支持相同下推。
4. **Connector 特定下推**：本次分布式中，PostgreSQL Connector 把过滤、列裁剪和动态过滤放到扫描侧；ClickHouse Connector 还能把 `GROUP BY customer_id` 聚合写成 ClickHouse 原生查询。
5. **Exchange 与 Join**：把计划拆成 Fragment，使用 Hash、Round-robin 等重分区方式，在节点间 Exchange；执行分区 Join、动态过滤和部分聚合。
6. **聚合、排序与 Limit**：把全局聚合拆成 Partial 和 Final 两阶段，先在本地减少数据再重分区；处理局部排序、最终合并和 Top-K 截断。
7. **分布式调度与资源控制**：创建 Stage、Task、Split，根据 active 节点调度任务，管理查询内存、并行度、Exchange 和结果页传输。

本次 `region_pair_high` 的 `EXPLAIN` 中可以看到：

- Direct 路径由 Trino 完成 `hash exchange by customer_id`、`partitioned InnerJoin`、按 region 的 partial/final aggregate 和最终排序。
- PostgreSQL 只执行带 `status`、`amount` 条件的过滤和列裁剪；动态过滤回到 PostgreSQL 扫描侧。
- AgentIR Partial 路径中，Trino 在 PostgreSQL SOURCE Fragment 中执行部分聚合，同时把 ClickHouse 聚合下推成 `TableScan[clickhouse:Query[... GROUP BY customer_id]]`。

### 两层优化的边界

还有一个关键细节：**AgentIR 生成 SQL 后，Trino 仍然会重新优化这条 SQL。** CTE 不是不可绕过的物理计划；Trino 可以在语义允许时内联、重排或进一步下推。因此 AgentIR 影响的是 Trino 的输入结构和候选计划空间，最终采用什么 Join 算法、是否分区、在哪里聚合，仍由 Trino 决定。

反过来，当前 AgentIR 原型也**没有**完成通用引擎级优化器的职责：

- 没有实现任意 SQL 到任意 SQL 的自动等价证明；
- E3/E4 的合并与 Partial 规则围绕受控 Workload 预先定义；
- E9 只是让模型选择策略并生成 SQL，模型不是形式化证明器；
- 不负责选择 Hash/Broadcast Join、Exchange Shuffle 或 Trino Split 调度；
- 不替代 Connector 的协议、类型系统和 Pushdown 实现。

所以实验中的两层分工可以概括为：**AgentIR 决定“给 Trino 什么问题”，Trino 决定“如何高效执行这个问题”。** E4 的主要收益来自 AgentIR 给 Trino 一个原本看不到的全局查询；E3 的单查询 Partial 收益较小，则是因为单个问题本来就在 Trino 的强优化范围内。

### 1. 客户端提交 SQL

实验客户端运行在 Linux 节点。`TrinoClient` 使用 HTTP REST 与 Coordinator 通信：

```text
POST /v1/statement
X-Trino-User: agentir
Content-Type: text/plain; charset=utf-8

<SQL text>
```

Coordinator 返回 JSON 响应和 `nextUri`。客户端继续 `GET` 这些 URI，直到没有下一页，再收集所有结果行和最终统计信息。E3-E9 的 `wall_ms` 从 `POST` 前开始，到最后结果页返回结束，包含 HTTP、规划、调度、执行、Internal Exchange 和结果回传。

ZeroTier 在这里承担实验环境的远程连接与控制，不意味着每次查询都要额外经过一台中心 Mac。E3-E9 的客户端、Trino、PostgreSQL 和 ClickHouse 都位于同一台 Linux 节点。

### 2. Coordinator 解析与生成分布式计划

Trino Coordinator 收到 SQL 后完成：

1. 解析 SQL 语法树；
2. 通过 `postgresql` 和 `clickhouse` 两个 Catalog 解析表、列和类型；
3. 执行逻辑优化与代价规划；
4. 把计划切成 Fragment，并创建 Stage、Task 和 Split；
5. 调度 SOURCE Fragment、Hash Exchange、Join、聚合和最终 SINGLE Fragment。

实验配置里 `node-scheduler.include-coordinator=true`。因此 E3 的单节点 Trino 中，Coordinator 也参与调度和执行；E7 增加第二个进程后，计划可以分布到 Coordinator 与 Worker 两个节点，但仍然在同一台 Linux 物理机上。

### 3. Connector 生成真正发往源数据库的查询

Trino 不会把完整的联邦 SQL 原样发给两个数据库。它根据 Connector 能力生成各自的源端工作：

- [`postgresql` Connector](https://trino.io/docs/current/connector/postgresql.html) 使用 JDBC 连接到 PostgreSQL 5432。Trino 把 `status = 'paid'`、`amount >= 980` 等可下推条件、所需列和动态过滤交给 PostgreSQL Connector；Connector 通过 JDBC `ResultSet` 读取结果。
- [`clickhouse` Connector](https://trino.io/docs/current/connector/clickhouse.html) 使用指向 HTTP 8123 端口的 JDBC 连接。除过滤和列裁剪外，ClickHouse Connector 还可以把可分解的 `GROUP BY` 聚合下推成 ClickHouse 查询。
- 源数据库返回的是 JDBC `ResultSet` 行，不是 E2 中的 CSV 文件。Trino Connector 把行交给对应 SOURCE Fragment，之后由 Trino 执行 Stage 之间的 Exchange 和跨源 Join。

保存的 `EXPLAIN (TYPE DISTRIBUTED)` 可以直接看到这种差异。下面是 `region_pair_high` 的 AgentIR Partial 计划摘要：

```text
Fragment 4 [SOURCE] PostgreSQL
  Aggregate[type = PARTIAL, keys = [customer_id, region]]
  └─ ScanFilter[
       constraint on [status, amount],
       columns = [customer_id, region, amount],
       dynamicFilters = {customer_id = #df_512}
     ]

Fragment 5 [SOURCE] ClickHouse
  TableScan[
    clickhouse:Query[
      SELECT customer_id, count(*) AS _pfgnrtd_0,
             sum(value) AS _pfgnrtd_1
      FROM events
      WHERE event_type = ? AND value >= ?
      GROUP BY customer_id
    ]
  ]
```

这一段揭示了一个容易混淆的地方：

- PostgreSQL 侧只见过滤、列裁剪和动态过滤，`GROUP BY` 没有被 PostgreSQL Connector 下推到数据库进程；局部聚合实际由 Trino 的 SOURCE Fragment 执行。
- ClickHouse 侧则可以把聚合真正下推到 ClickHouse，Trino 只接收 `customer_id`、`count` 和 `sum` 三列。
- 所以在 E3 和 E4 里，`AgentIR Partial` 更准确的描述是“跨源 Join 前的 Trino 可见局部聚合计划”，而不是“两个源数据库都完成了完整聚合”。
- E5 才是例外：它通过源数据库客户端显式创建物化表，让 PostgreSQL 和 ClickHouse 都先在本地执行聚合。

### 4. Trino 内完成 Exchange 与跨源 Join

Direct 路径中，两个 SOURCE Fragment 把过滤后的明细交给 Hash Fragment：

```text
PostgreSQL filtered rows ─┐
                         ├─ hash exchange by customer_id
ClickHouse filtered rows ┘
         → partitioned InnerJoin
         → partial aggregate by region
         → final aggregate + sort
         → 5 output rows
```

AgentIR Partial 路径中，进入 Join 的数据形态发生变化：

```text
PG filtered rows → Trino source-stage partial aggregate
                  (customer_id, region, count, sum)

CH → ClickHouse GROUP BY customer_id
     (customer_id, count, sum)

two compact streams → hash exchange by customer_id
                    → InnerJoin
                    → reconstruct count × count and sum × count
                    → final aggregate by region
                    → 5 output rows
```

Direct 与 Partial 都通过 Trino 完成跨源 Join。AgentIR 没有把 Join 拉到一个自研中心执行器，也没有在查询执行时改变存储引擎；它改变的是提交给 Trino 的 SQL 语义形态，让 Trino 更早地压缩需要跨源传输的数据。

### 5. 结果返回与指标采集

SINGLE Fragment 把结果页返回 Coordinator，Coordinator 再通过 REST 响应交给客户端。客户端对结果做数值归一化，与基线结果逐行比较并计算 SHA-256。性能指标来自 Trino 最终响应中的统计字段：

- `processedRows`：Trino 各 Stage 处理的行数总和，不等同于源表 1.2 亿行；
- `internalNetworkInputBytes`：Trino Stage 内部 Exchange 接收字节数；
- `cpuTimeMillis`：任务 CPU 时间；
- `peakMemoryBytes`：查询运行过程中观察到的峰值内存；
- 客户端墙钟时间：最接近 Agent 等待结果所需的总时间。

在单节点 E3 中，Internal Exchange 仍然存在并计入统计，但传输走本机网络栈，因此降低 Exchange 字节不一定降低端到端墙钟时间。E7 的双节点 Exchange 经过同机 Docker 网络，仍然没有真实 WAN 延迟。

### E2 与 E5 的非标准路径

E2 的历史 Data Shipping 路径不经过 Trino：Linux 上的 PostgreSQL 用 `COPY ... TO STDOUT` 返回 CSV，ClickHouse 用 HTTP `CSVWithNames` 返回 CSV，本机协调器通过 ZeroTier 接收并写入临时文件，再由本地 DuckDB 加载和 Join。它只用于测量搬运、下推和部分聚合的数量级差异。

E5 的物化阶段也不经过 Trino。协调器直接执行：

```text
PostgreSQL:
  CREATE UNLOGGED TABLE ... AS SELECT ...
  CREATE INDEX ...; ANALYZE ...;

ClickHouse:
  CREATE TABLE ... ENGINE = MergeTree ORDER BY ...
  AS SELECT ... GROUP BY ...;
```

物化完成后，3 条最终查询再通过 `postgresql.public.agentir_shared_orders_950` 和 `clickhouse.agentir.agentir_shared_events_950` 两个 Trino Catalog 执行。E5 的总耗时因此同时覆盖源数据库写入和标准 Trino 查询。

## 统一实验配置

<div class="table-scroll config-table" markdown="1">

| 项目 | 配置 |
| --- | --- |
| 执行节点 | Ubuntu 22.04，Linux，8 逻辑核，15.36 GiB RAM |
| 网络 | ZeroTier 实验控制面；后续数据查询与执行均在 Linux 节点内部 |
| 关系数据源 | PostgreSQL 16 Alpine Docker |
| 列式数据源 | ClickHouse 24.8 Alpine Docker |
| 联邦执行器 | Trino 484 Docker |
| 主数据规模 | PostgreSQL `60,000,000` 行；ClickHouse `60,000,000` 行；合计 `120,000,000` 行 |
| 数据连接 | `postgresql`、`clickhouse` 两个 Trino Catalog |
| 数据生成 | 固定线性同余哈希生成器，确定性重复 |
| 执行路径 | Trino 直接读取两个源 Catalog，跨源 Join 由 Trino 执行 |
| 正确性 | 与 Direct SQL/Oracle 输出规范化后逐行比较，并对结果计算 SHA-256 |

</div>

第一轮单源实验 E1 使用两个 2000 万行的 DuckDB 数据源；历史架构基线 E2 使用每个源 10 万行、由中心 DuckDB 聚合的数据搬运路径。E2 只用于观察 Data Shipping 与 Pushdown 的传输量差异，不代表最终执行架构，也不与 Trino Direct 直接比较绝对加速比。

### 1.2 亿行测试数据

主实验不是公开 benchmark，而是为跨源 Join 和可分解聚合构造的确定性测试集：

- `orders`：6000 万行，字段为 `order_id`、`customer_id`、`status`、`channel`、`region`、`amount`、`order_date`；
- `events`：6000 万行，字段为 `event_id`、`customer_id`、`event_type`、`device`、`region`、`value`、`event_time`；
- 两表 `customer_id` 都落在 0-499999 之间，形成大量跨源匹配；
- `orders.status` 包含 paid、shipped、cancelled 等值，`amount` 为 0.5-999.5；
- `events.event_type` 包含 purchase、view、click，`value` 为 0.25-99.25；
- PostgreSQL 表数据约 4.66 GB，含索引约 8.25 GB；ClickHouse 压缩后约 775.6 MiB。

数据是热缓存状态。所有观测描述同一 Linux 主机内、同一批容器和热数据上的行为，不包含冷缓存或跨机房网络效应。

## 实验矩阵

下表汇总九组实验。E1-E9 的规模、策略和重复次数不同，不能把所有加速比放进同一个排行榜。

<div class="table-scroll" markdown="1">

| 编号 | 规模与负载 | 对比策略 | 运行数 | 结果 |
| --- | --- | --- | ---: | --- |
| E1 | 2 × 2000 万行 DuckDB，64 条查询，16 Agent | 独立、缓存、子计划复用、复用 + 聚合融合 | 5 档 × 4 × 3 | 全部一致 |
| E2 | 2 × 10 万行 PG/CH，6 个跨源查询 | Full Ship、Pushdown、Partial Aggregate、Adaptive | 6 × 4 × 3 | 72/72 一致 |
| E3 | 1.2 亿行，6 个跨源查询 | Trino Direct、AgentIR Partial | 6 × 2 × 3 | 36/36 一致 |
| E4 | 1.2 亿行，3 组 × 4 Agent | 独立 SQL、合并 Direct、合并 Partial | 3 × 3 × 3 | 27/27 一致 |
| E5 | 1.2 亿行，3 个共享过滤查询 | 独立 Direct、共享源片段物化 | 2 × 3 | 6/6 一致 |
| E6 | 1.2 亿行，4 Agent 按 0/40/80/120 ms 到达 | 立即并发、50/100/150 ms 窗口、Oracle Batch | 5 × 3 | 15/15 一致 |
| E7 | 1.2 亿行，6 查询 | 单节点 Trino、同机 2 节点 Trino | 6 × 2 × 3 | 36/36 一致 |
| E8 | 真实 Trino 查询 + 缓存键 | 同租户、跨租户、快照、TTL、模板缓存 | 5 项检查 | 5/5 通过 |
| E9 | 1.2 亿行，6 个自然语言问题 | Direct SQL、AgentIR Plan + SQL | 6 × 2 | 12/12 一致 |

</div>

### E1：同一单源内，多查询共享何时值得

E1 使用 64 条固定 Oracle SQL 和 16 个逻辑 Agent，扫描 `0/3/6/9/12` 个 active 可优化查询簇。完全重叠时的结果如下：

<div class="table-scroll" markdown="1">

| 策略 | 中位耗时 | 相对独立 | DB 调用 | 基表扫描 |
| --- | ---: | ---: | ---: | ---: |
| 独立执行 | 2.59 s | 1.00x | 64 | 64 |
| 精确结果缓存 | 2.14 s | 1.21x | 52 | 52 |
| 公共子计划物化 | 2.52 s | 1.03x | 60 | 28 |
| 物化 + 兼容聚合融合 | 1.93 s | 1.34x | 44 | 28 |

</div>

精确缓存的收益最稳定。单独物化公共子计划在中等重叠率下出现过 `0.95x` 和 `0.97x` 的负收益，因为临时表写入成本没有被足够的复用次数摊薄。只有与聚合融合结合、重叠率达到约 75% 以上后，基表扫描从 64 降到 28，才转化为稳定端到端收益。

### E2：Data Shipping 只作为历史基线

E2 通过 ZeroTier 把两个 10 万行数据源的 CSV 拉到本机 DuckDB。Full Ship 每次固定传输约 `10.95 MiB`；Filter/Projection Pushdown 降到 `0.15-1.16 MiB`；Partial Aggregate 对可分解查询降到 `0.03-0.34 MiB`。

这组实验说明网络传输是跨源查询的主导成本之一，但 Full Ship 是弱基线。后续 E3-E9 完全改用 Linux 上的 Trino Direct，不再用本机 DuckDB 聚合。

### E3：Trino Direct 之上，显式预聚合还有多少增量

以下数值来自 Linux 上 1.2 亿行数据的原始运行记录：

<div class="table-scroll" markdown="1">

| 查询 | Direct | AgentIR Partial | 耗时比 | 处理行数比 | Internal Exchange 比 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `customer_pair_top20` | 3.37 s | 3.66 s | 0.92x | 0.69x | 0.62x |
| `raw_pair_top20` | 3.52 s | 3.59 s（回退） | 0.98x | 1.00x | 1.00x |
| `region_device_matrix` | 4.58 s | 4.53 s | 1.01x | 0.75x | 0.96x |
| `region_pair_high` | 3.96 s | 3.91 s | 1.01x | 0.67x | 0.38x |
| `region_pair_medium` | 4.12 s | 4.28 s | 0.96x | 0.67x | 0.96x |
| `semi_join_event_region` | 4.26 s | 3.96 s | 1.08x | 0.42x | 1.00x |

</div>

处理行数下降约 `25%-58%`，CPU 时间在多项查询上明显下降；但单节点 Trino 的 Internal Exchange 走本地网络，源端扫描、JDBC 和调度成本占主导，所以多数查询没有稳定端到端加速。`raw_pair_top20` 必须保留 `order_id` 和 `event_id` 明细，无法通过聚合重构，因此正确回退到 Direct。

### E4：跨 Agent 查询合并

每个查询组包含 4 个 Agent 请求。它们共享过滤和跨源 Join，但分别请求：

- `pair_count`
- `pair_score_sum`
- `average_pair_score`
- `matched_customers`

<div class="table-scroll" markdown="1">

| 查询组 | 策略 | Trino 查询数 | 中位耗时 | 相对独立 | 处理行数 | Internal Exchange |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `high_pair_region` | 独立 Direct | 4 | 11.17 s | 1.00x | 4,799,848 | 79.66 MiB |
|  | 合并 Direct | 1 | 2.91 s | 3.84x | 1,199,962 | 26.65 MiB |
|  | 合并 AgentIR Partial | 1 | 3.08 s | 3.63x | 799,970 | 21.49 MiB |
| `medium_pair_region` | 独立 Direct | 4 | 13.69 s | 1.00x | 11,999,844 | 199.15 MiB |
|  | 合并 Direct | 1 | 3.75 s | 3.65x | 2,999,961 | 87.36 MiB |
|  | 合并 AgentIR Partial | 1 | 3.80 s | 3.61x | 1,999,981 | 58.27 MiB |
| `broad_pair_region` | 独立 Direct | 4 | 16.30 s | 1.00x | 19,199,796 | 318.63 MiB |
|  | 合并 Direct | 1 | 4.69 s | 3.48x | 4,799,949 | 131.11 MiB |
|  | 合并 AgentIR Partial | 1 | 4.53 s | 3.60x | 3,109,980 | 92.55 MiB |

</div>

主要收益来自把 4 次重复扫描和跨源 Join 变成 1 次，合并 Direct 已获得 `3.48-3.84x` 加速。AgentIR Partial 在此基础上把处理行数进一步压到合并 Direct 的 `65%-67%`，Internal Exchange 压到 `67%-81%`；medium 和 broad 组的 CPU 时间分别从 `3.04 s` 降到 `1.61 s`、从 `5.41 s` 降到 `2.25 s`。不过在本机 Trino 上，额外资源节省没有再转化为明显延迟收益。

### E5：共享源片段物化与复用

三个 Agent 查询共享同一跨源过滤，但分别按 region、region-device 和 customer Top-20 聚合。系统先在 PostgreSQL 和 ClickHouse 内各物化一次局部预聚合，再由三条最终 SQL 复用。

<div class="table-scroll" markdown="1">

| 策略 | 总耗时 | 相对独立 | 物化耗时 | Trino 耗时 | Internal Exchange | CPU 时间 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 独立 Direct | 11.14 s | 1.00x | 0 s | 11.14 s | 180.07 MiB | 7.41 s |
| 源端物化 + 复用 | 3.97 s | 2.80x | 2.12 s | 1.85 s | 48.26 MiB | 1.34 s |

</div>

物化时间包含建表、索引创建、`ANALYZE` 和 Trino 最终查询。即使把这些成本全部计入，总耗时仍有 `2.80x` 加速，Internal Exchange 减少约 `73%`，CPU 时间减少约 `82%`。

### E6：在线到达与合并等待窗口

4 个 Agent 请求分别在 `0`、`40`、`80`、`120 ms` 到达，并共享同一个过滤和 Join：

<div class="table-scroll" markdown="1">

| 策略 | Trino 查询数 | Makespan | Agent P50 | Agent P95 |
| --- | ---: | ---: | ---: | ---: |
| 立即并发 | 4 | 6.17 s | 5.68 s | 6.09 s |
| 50 ms 窗口 | 2 | 4.92 s | 4.73 s | 4.84 s |
| 100 ms 窗口 | 2 | 4.49 s | 4.41 s | 4.49 s |
| 150 ms 窗口 | 1 | 3.87 s | 3.79 s | 3.87 s |
| Oracle Batch | 1 | 3.75 s | 3.67 s | 3.75 s |

</div>

等待窗口已经计入 Makespan 和 Agent 延迟。150 ms 窗口相对立即并发约 `1.59x`，距离已知全部请求的离线上界只差 `0.12 s`。这验证了短窗口在线合并的机制，但不代表任意到达分布和长尾延迟下都适用。

### E7：同机增加第二个 Trino Worker

Linux 节点上启动第二个 Trino Worker，集群变为 1 个 Coordinator 和 1 个 active Worker，重复 E3 的 6 个查询和 2 种策略：

- 单节点 Direct 的 6 查询中位耗时之和：`21.44 s`；
- 同机双节点 Direct：`23.82 s`，约慢 `11%`；
- 单节点 AgentIR Partial：`21.59 s`；
- 同机双节点 AgentIR Partial：`23.92 s`；
- 36/36 次结果一致。

同机第二个 Worker 没有增加物理资源或独立存储，反而引入跨节点调度和 Exchange。这组结果不能用来否定多 Worker；它只说明要验证分布式收益，Worker 必须位于不同物理主机，最好有独立存储和真实网络约束。

### E8：权限、快照与新鲜度门禁

策略缓存和片段复用不能只按 SQL 模板命中。实验使用真实 Trino 查询验证下面的复用键：

```text
template_id + tenant + policy_scope + snapshot
```

同时叠加 TTL 和数据新鲜度检查。五项检查全部通过：

<div class="table-scroll" markdown="1">

| 检查 | 结果 |
| --- | --- |
| 同租户、同快照、同策略允许复用 | 通过 |
| 不同租户和行级策略禁止共享 | 通过 |
| 快照版本变化后缓存失效 | 通过 |
| TTL 过期后缓存失效 | 通过 |
| 仅按 SQL 模板缓存会产生跨租户错误结果 | 通过 |

</div>

策略感知缓存实际执行了 5 次 Trino 查询，并命中 1 次合规缓存。跨租户检查取得了两个不同结果：North 返回 North，South 返回 South。它没有额外发起一次错误的缓存命中，而是用 `North != South` 做反事实检查：如果缓存键只包含模板 ID，同一模板桶将复用 North 的结果并错误返回给 South。这个检查验证的是键设计的危险，不是线上已经发生的数据泄漏。

### E9：DeepSeek 规划成本

6 个跨源问题分别运行两种模式：

- `direct_sql`：模型直接生成跨源 Trino SQL；
- `agentir_plan`：模型输出 `strategy` 和 `sql`，在严格等价时选择 `partial_aggregate`，否则选择 `direct`。

<div class="table-scroll" markdown="1">

| 模式 | SQL 成功 | 结果正确 | 策略正确 | 平均 Token | 平均 API 延迟 | 平均总延迟 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct SQL | 6/6 | 6/6 | 6/6 | 719.8 | 2.27 s | 6.20 s |
| AgentIR Plan | 6/6 | 6/6 | 6/6 | 1,684.8 | 5.52 s | 9.50 s |

</div>

DeepSeek 在这个受控小样本上能稳定选对策略，但结构化规划把平均 Token 推到 `2.34x`，API 延迟推到 `2.43x`，总延迟从 `6.20 s` 增加到 `9.50 s`。这说明 AgentIR 的数据库执行收益必须覆盖额外规划成本，不能只比较 SQL 执行时间。

## 测试任务与输出样例

### 代表性任务输入

主实验覆盖高、中、宽选择率聚合、Top-20、区域设备矩阵、半连接和不可预聚合的明细 Top-20。下面是两个代表性输入：

<div class="table-scroll" markdown="1">

| 任务 ID | 输入条件 | 期望输出 |
| --- | --- | --- |
| `region_pair_high` | `orders.status = 'paid' AND amount >= 980`；`events.event_type = 'purchase' AND value >= 98` | 按 region 输出 `pair_count`、`pair_score` |
| `raw_pair_top20` | 相同过滤条件，但保留 `order_id`、`event_id` 明细 | 按 `pair_score DESC, order_id ASC, event_id ASC` 输出 20 行 |

</div>

### SQL 改写：Direct 与 Join 前预聚合

`region_pair_high` 的 Trino Direct 查询直接在跨源明细 Join 上聚合：

```sql
SELECT
  o.region,
  COUNT(*) AS pair_count,
  SUM(o.amount + e.value) AS pair_score
FROM postgresql.public.orders o
INNER JOIN clickhouse.agentir.events e
  ON o.customer_id = e.customer_id
WHERE o.status = 'paid'
  AND o.amount >= 980
  AND e.event_type = 'purchase'
  AND e.value >= 98
GROUP BY o.region
ORDER BY o.region
```

AgentIR 先构造以 Join Key 为粒度的局部预聚合 SQL；Trino 会把 PostgreSQL 侧的聚合放进 SOURCE Fragment，并把 ClickHouse 侧的聚合进一步下推给 ClickHouse。随后利用

<div class="formula-block" role="math">pair_count = Σ(o.count × e.count)
pair_score = Σ(o.sum × e.count + e.sum × o.count)</div>

在 Trino 中完成合并：

```sql
WITH o AS (
  SELECT
    customer_id,
    region,
    COUNT(*) AS order_count,
    SUM(amount) AS order_sum
  FROM postgresql.public.orders
  WHERE status = 'paid' AND amount >= 980
  GROUP BY customer_id, region
),
e AS (
  SELECT
    customer_id,
    COUNT(*) AS event_count,
    SUM(value) AS event_sum
  FROM clickhouse.agentir.events
  WHERE event_type = 'purchase' AND value >= 98
  GROUP BY customer_id
)
SELECT
  o.region,
  SUM(o.order_count * e.event_count) AS pair_count,
  SUM(o.order_sum * e.event_count + e.event_sum * o.order_count) AS pair_score
FROM o
INNER JOIN e ON o.customer_id = e.customer_id
GROUP BY o.region
ORDER BY o.region
```

这个变换只有在 `COUNT`、`SUM` 和 Join 的乘法展开语义严格等价时才能应用。`COUNT(DISTINCT ...)` 或需要输出具体 `order_id`、`event_id` 的查询不能直接套用，因此优化器必须保留 Direct Fallback。

### 实际查询输出

`region_pair_high` 在 Linux Trino 上返回的规范化结果如下。数值浮点列保留 4 位小数：

<div class="table-scroll" markdown="1">

| region | pair_count | pair_score |
| --- | ---: | ---: |
| Central | 57,486 | 62,818,180.5000 |
| East | 57,564 | 62,903,577.0000 |
| North | 57,498 | 62,831,131.5000 |
| South | 57,588 | 62,929,437.0000 |
| West | 57,516 | 62,850,627.0000 |

</div>

E4 的合并 AgentIR Partial 查询同时计算四个指标，输出为：

<div class="table-scroll" markdown="1">

| region | pair_count | pair_score_sum | average_pair_score | matched_customers |
| --- | ---: | ---: | ---: | ---: |
| Central | 57,486 | 62,818,180.5000 | 1,092.7562 | 8,728 |
| East | 57,564 | 62,903,577.0000 | 1,092.7590 | 8,733 |
| North | 57,498 | 62,831,131.5000 | 1,092.7533 | 8,731 |
| South | 57,588 | 62,929,437.0000 | 1,092.7526 | 8,725 |
| West | 57,516 | 62,850,627.0000 | 1,092.7503 | 8,735 |

</div>

E5 在阈值 `amount >= 950`、`value >= 95` 下，两侧共享片段表合并后的 `region_pair_summary` 返回：

<div class="table-scroll" markdown="1">

| region | pair_count | pair_score |
| --- | ---: | ---: |
| Central | 863,964 | 920,984,847.0000 |
| East | 863,970 | 920,992,549.5000 |
| North | 863,928 | 920,945,850.0000 |
| South | 864,018 | 921,041,017.5000 |
| West | 864,060 | 921,088,989.0000 |

</div>

正确性检查不比较执行计划或性能数字，而是比较结果：整数按整数归一化，浮点值保留 4 位小数，保留行顺序，最终对规范化结果计算 SHA-256。Direct、合并、Partial、在线窗口和双 Worker 的每次运行都必须与对应参考结果一致。

### LLM 规划输出样例

`raw_pair_top20` 要求返回具体明细，无法通过两侧预聚合恢复。DeepSeek 在 `agentir_plan` 模式下输出了正确的 Direct 决策：

```json
{
  "strategy": "direct",
  "sql": "SELECT o.order_id, e.event_id, o.customer_id, o.amount AS order_amount, e.value AS event_value, o.amount + e.value AS pair_score FROM postgresql.public.orders o JOIN clickhouse.agentir.events e ON o.customer_id = e.customer_id WHERE o.status = 'paid' AND o.amount >= 980 AND e.event_type = 'purchase' AND e.value >= 98 ORDER BY pair_score DESC, o.order_id ASC, e.event_id ASC LIMIT 20"
}
```

这次输出总计 729 Token，API 延迟 `1.73 s`，Trino 执行 `3.51 s`，端到端 `5.23 s`，结果与 Oracle 一致。这里最重要的不是模型生成了 SQL，而是它识别出**该查询不应做预聚合**。

## 这组实验能说明什么

### 已验证的收益

1. **兼容请求合并**：减少重复扫描与重复跨源 Join，是本轮最明确的收益来源。
2. **共享源片段**：在多个查询共享同一过滤和 Join Key 时，物化一次并复用的总收益明显。
3. **短窗口在线合并**：150 ms 窗口接近离线批处理上界，证明在线调度层值得继续研究。
4. **资源可预测下降**：语义等价预聚合稳定减少处理行数、Exchange 字节和 CPU 时间，即使单机延迟不一定下降。
5. **安全复用必须带治理语义**：租户、策略范围、快照和 TTL 必须进入缓存键。

### 尚未证明的部分

- 所有容器仍在同一台 Linux 主机，没有跨机房 Worker 和真实 WAN Exchange；
- 数据集是确定性自建数据，不是生产轨迹或公开 benchmark；
- E4 只覆盖可代数合并的聚合指标，不代表任意 SQL 都能合并；
- E6 只有一个 4 请求查询组，尚未覆盖随机到达、取消、超时和非兼容请求；
- E5 的物化表没有接入生产更新流，长期一致性和失效机制尚未验证；
- E9 只有 6 个问题、一个模型和一次固定温度采样，不能外推到复杂 Schema；
- 没有完整测量冷缓存、存储抖动、并发隔离和生产权限审计。

## 相关项目与文档

- [Trino 文档](https://trino.io/docs/current/)；GitHub：<a href="https://github.com/trinodb/trino">https://github.com/<wbr>trinodb/<wbr>trino</a>。
- [PostgreSQL 文档](https://www.postgresql.org/docs/)；GitHub：<a href="https://github.com/postgres/postgres">https://github.com/<wbr>postgres/<wbr>postgres</a>。
- [ClickHouse 文档](https://clickhouse.com/docs)；GitHub：<a href="https://github.com/ClickHouse/ClickHouse">https://github.com/<wbr>ClickHouse/<wbr>ClickHouse</a>。
- [DuckDB 文档](https://duckdb.org/docs/)；GitHub：<a href="https://github.com/duckdb/duckdb">https://github.com/<wbr>duckdb/<wbr>duckdb</a>。
- [ZeroTier 文档](https://docs.zerotier.com/)；GitHub：<a href="https://github.com/zerotier/ZeroTierOne">https://github.com/<wbr>zerotier/<wbr>ZeroTierOne</a>。
- [DeepSeek API 文档](https://api-docs.deepseek.com/)。

这些项目构成实验的执行与连接基础，但没有改变本文的结论边界：结果只对应当前自建 workload、单 Linux 主机、Trino 484 和有限重复次数。

## 结论

这轮实验把 AgentIR 重新收敛到一个更具体的系统位置：

1. 模型仍然生成 SQL，执行器使用 Trino 这类成熟联邦引擎；
2. AgentIR 在引擎之上识别跨 Agent、跨查询的重复工作和可共享语义；
3. 最重要的工作是查询合并、等价预聚合、公共片段复用和在线合并窗口；
4. 资源节省不能自动等同于延迟收益，必须区分单机本地 Exchange 与真正跨主机网络；
5. 权限、快照和 TTL 不是后置功能，而是共享缓存能否成立的前置条件。

下一步真正有决定性的实验，是把 Trino Worker 放到不同物理主机或不同网络域，并加入真实更新流、随机在线负载和更大规模的权限约束。只有在强网络约束下，AgentIR 对 Exchange、共享计算和在线调度的收益才可能从“资源可预测下降”转化为“端到端延迟稳定下降”。
