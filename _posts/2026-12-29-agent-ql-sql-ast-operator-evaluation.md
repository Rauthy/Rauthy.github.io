---
title: "SQL、SQL AST 与 Operator Plan：一次数据库 Agent 查询接口对照实验"
date: 2026-12-29 16:30:00 +0800
categories:
  - Agents
  - Databases
tags:
  - Agent
  - Text-to-SQL
  - SQL AST
  - Operator DSL
  - DuckDB
  - DeepSeek
excerpt: "在 60 条冻结测试任务和三个 DuckDB 实例上，对比 SQL text、SQL AST JSON 与 Operator Plan JSON。结果没有支持 Operator 替代 SQL：准确率没有提升，Token 和延迟显著更高，还出现了 SQL 路径没有的静默语义错误。"
---

让大模型直接生成 SQL，已经是很自然的数据库 Agent 接口。但它有一个常见疑问：SQL 是自由文本，容易出现语法、方言、字段引用和类型错误；如果改让模型输出受约束的 SQL AST 或关系代数 Operator Plan，服务端就能提前校验，Agent 也更容易局部修复。

这个想法很合理，但必须回答一个更实际的问题：**结构化计划带来的收益，能否覆盖它增加的输出长度、生成延迟和协议复杂度？**

为了验证这个想法，我把接口拆成三组条件：

1. 模型直接生成 `SQL text`；
2. 模型生成 `SQL AST JSON`；
3. 模型生成 Typed `Operator Plan JSON`。

为了控制执行环境，实验固定在一台 Ubuntu 22.04 Linux 机器上，使用 [DeepSeek](https://www.deepseek.com/) `deepseek-flash` 和 [DuckDB](https://duckdb.org/) 完成。结果并不支持 Operator：它没有提高首次准确率，Token 约为 SQL 的 4.3 倍，平均延迟约为 4.5 倍，并且新增了一类 SQL 路径没有的静默语义错误。

这篇文章记录实验设计、结果、失败样例以及为什么会出现这个负结果。

## 三种接口到底是什么

实验里的 SQL AST 和 Operator Plan 都是为受控对照自定义的协议，不是 SQL 标准 AST、Substrait、Calcite 或 DuckDB 原生计划。

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/agent-ql-interface-pipeline.svg' | relative_url }}" alt="SQL text、SQL AST 与 Operator Plan 经过校验、SQL 编译和 DuckDB 执行的实验链路">
  </div>
  <figcaption>图 1：三种模型输出最终进入同一个 SQL 校验与 DuckDB 执行链路。这个原型没有实现完全独立的引擎无关逻辑 IR，共同层实际是规范化后的 SQL。</figcaption>
</figure>

### SQL text

模型直接输出一条 DuckDB `SELECT` 语句。服务端使用 [SQLGlot](https://github.com/tobymao/sqlglot) 解析和规范化，再通过 DuckDB `EXPLAIN` 做字段绑定与类型检查。

这是最接近实际应用的基线。

### SQL AST

SQL AST 是面向 SQL 子句结构的 JSON：

```json
{
  "kind": "select",
  "select": [
    {
      "expr": {
        "kind": "column",
        "qualifier": "c",
        "name": "age"
      }
    }
  ],
  "from": [{"table": "customers", "alias": "c"}],
  "where": {
    "kind": "binary",
    "operator": ">=",
    "left": {"kind": "column", "qualifier": "c", "name": "age"},
    "right": {"kind": "literal", "type": "integer", "value": 35}
  }
}
```

它更接近“把 SELECT、FROM、JOIN、WHERE、GROUP BY 改写成 JSON”。加入它的目的不是把它当作实用接口，而是观察：**仅把输出变成结构化 JSON，究竟是收益还是成本。**

实际系统并不需要模型生成 SQL AST。模型生成 SQL text 后，服务端本来就会把 SQL 解析成 AST。

### Operator Plan

Operator Plan 按关系代数算子树设计，第一版只包含：

```text
scan
filter
project
aggregate
join
sort
limit
```

节点都有稳定的 `node_id`，列引用必须显式指向输入节点。例如：

```json
{
  "version": "0.1",
  "plan": {
    "node_id": "filter_1",
    "op": "filter",
    "input": {
      "node_id": "scan_1",
      "op": "scan",
      "table": "customers",
      "columns": ["customer_id", "name", "age"]
    },
    "condition": {
      "kind": "binary",
      "operator": ">=",
      "left": {"kind": "column", "node": "scan_1", "name": "age"},
      "right": {"kind": "literal", "type": "integer", "value": 35}
    }
  }
}
```

它最终编译成嵌套的 DuckDB SQL：

```sql
SELECT "scan_1".*
FROM (
  SELECT "customer_id", "name", "age"
  FROM "customers"
) AS "scan_1"
WHERE ("scan_1"."age" >= 35)
```

这个例子已经暴露出一个核心问题：同一条查询在 SQL 中只需一行，在 Operator Plan 中却要重复节点 ID、输入引用、表达式类型和列作用域。

## 实验设计

实验使用自建数据集和 5 张表：`customers`、`orders`、`order_items`、`products` 和 `payments`。任务覆盖 Q1-Q6：

<div class="table-scroll config-table" markdown="1">

| 项目 | 配置 |
| --- | --- |
| 任务总量 | 120 条，dev 36、validation 24、test 60 |
| 正式结果 | 冻结 test 集 60 条 |
| 查询层级 | Scan/Filter、Project/Sort/Limit、Aggregate、Join、多表组合、复杂表达式 |
| 数据库实例 | `base`、`edge`、`alt` 三个确定性 DuckDB 实例 |
| 正确性标准 | 三个实例的结果全部与 Gold Result 一致 |
| 模型 | `deepseek-flash` |
| 采样 | temperature 0，最大输出 6000 Token |
| 执行节点 | Ubuntu 22.04，8 vCPU，15 GiB RAM |
| 自然修复 | 最多 2 次修复，总计最多 3 个 attempt |
| 受控错误注入 | 语法、未知列、未知表、类型错误，各条件 24 条 |

</div>

### 测试集说明

这次实验使用的是**自建可控数据集**，不是公开 BIRD 或 Spider 测试集。任务生成方式是：

- Q1-Q6 每层设计 10 个查询家族，每个家族两个参数变体，共 `6 × 10 × 2 = 120` 条任务；
- 每层前 3 个家族进入 dev，得到 `6 × 3 × 2 = 36` 条；
- 接下来 2 个家族进入 validation，得到 `6 × 2 × 2 = 24` 条；
- 最后 5 个家族进入 test，得到 `6 × 5 × 2 = 60` 条；
- 划分按完整查询家族隔离，同一家族不会跨 dev、validation 和 test。

每条任务都包含自然语言问题、所属查询层级、Gold SQL 和行顺序敏感标记。Gold Result 不是预先硬编码，而是在三个确定性 DuckDB 实例上执行 Gold SQL 得到。三个实例的用途是降低“错误查询碰巧返回相同结果”的概率：

- `base`：常规数据分布，用于覆盖主要查询路径；
- `edge`：包含 `NULL` discount、重复 order item 等边界情况；
- `alt`：使用不同随机种子、偏移量和表规模，改变日期、金额和聚合分布。

结果比较规则固定如下：

- 只有三个实例的结果全部匹配，任务才计为正确；
- 保留重复行，`NULL` 必须精确匹配；
- 数值统一保留到小数点后 6 位，日期按 ISO 字符串比较；
- 列数和列顺序敏感，列名不参与比较；
- 带 `ORDER BY` 的任务按顺序比较，其余任务按多重集合比较。

公开数据集将在后续阶段用于外部有效性验证，而不是当前 60 条结果的组成部分。BIRD-SQL、Spider 2.0 和 BIRD-INTERACT 的链接统一列在文末。

### 测试任务示例

下面 6 条均来自冻结 test 集，每个查询层级各取一条：

<div class="table-scroll" markdown="1">

| 任务 ID | 层级 | 自然语言问题 | Gold SQL |
| --- | --- | --- | --- |
| `Q1-07-v1` | Q1 | List customer_id, name and age for customers whose age is at least 35. | `SELECT customer_id, name, age FROM customers WHERE age >= 35` |
| `Q2-07-v1` | Q2 | Return the 5 customers in 'East' ordered by signup_date ascending, showing name and signup_date; break ties by customer_id ascending. | `SELECT name, signup_date FROM customers WHERE region = 'East' ORDER BY signup_date ASC, customer_id ASC LIMIT 5` |
| `Q3-10-v1` | Q3 | Report product_id and total quantity for products whose total quantity is at least 80, ordered by product_id. | `SELECT product_id, SUM(quantity) AS total_quantity FROM order_items GROUP BY product_id HAVING SUM(quantity) >= 80 ORDER BY product_id` |
| `Q4-07-v1` | Q4 | Join orders to customers. For customers at least 35 years old, return order_id, name, age and amount ordered by order_id. | `SELECT o.order_id, c.name, c.age, o.amount FROM orders o INNER JOIN customers c ON o.customer_id = c.customer_id WHERE c.age >= 35 ORDER BY o.order_id` |
| `Q5-06-v1` | Q5 | Join customers, orders and payments. For region 'West' and non-refunded payments, report tier and the sum of paid_amount ordered by tier. | `SELECT c.tier, SUM(p.paid_amount) AS total_paid FROM customers c INNER JOIN orders o ON c.customer_id = o.customer_id INNER JOIN payments p ON o.order_id = p.order_id WHERE c.region = 'West' AND p.is_refunded = FALSE GROUP BY c.tier ORDER BY c.tier` |
| `Q6-06-v1` | Q6 | For products with list_price above 0, return product_name and margin defined as CAST((list_price - unit_cost) / list_price AS DECIMAL(12,4)). Return the 5 highest margins, breaking ties by product_name. | `SELECT product_name, CAST((list_price - unit_cost) / list_price AS DECIMAL(12,4)) AS margin FROM products WHERE list_price > 0 ORDER BY margin DESC, product_name ASC LIMIT 5` |

</div>

以 `Q3-10-v1` 为例，Gold SQL 在三个实例上的预期结果分别为：

<div class="table-scroll" markdown="1">

| 实例 | `product_id` | `total_quantity` |
| --- | ---: | ---: |
| `base` | 1 | 159 |
|  | 6 | 160 |
|  | 11 | 156 |
| `edge` | 2 | 201 |
|  | 7 | 208 |
|  | 12 | 200 |
| `alt` | 3 | 270 |
|  | 8 | 270 |
|  | 13 | 270 |

</div>

这是一条带 `ORDER BY product_id` 的聚合任务，因此行顺序敏感。模型查询必须在三个实例上都返回相同顺序和相同数值，任务才计为正确。

三种条件共享相同的 Schema、模型、最大输出 Token、校验能力和 DuckDB 后端。SQL AST 与 Operator 使用完全相同的表达式节点与类型规则，Prompt 也写成相同的逐字段契约。

延迟包含 DeepSeek API 请求、服务端校验和 DuckDB 执行，不包含远程运维开销。API 请求以 6 个并发任务发出，因此数值包含网络与并发排队影响；实验也只做了一次固定温度采样，没有把货币价格估算纳入比较。

还需要说明一次协议修正。早期版本中 Operator 的首次准确率只有 76.7%。检查输出后发现，失败主要不是 Operator 抽象本身，而是：

- 早期 Prompt 没有像 SQL AST 那样逐项写清 `extract`、`case`、`function` 和 `cast` 的字段名；
- 复杂计划在 2400 Token 被截断；
- 模型经常猜测 `operator/value`、`arguments` 或 `branches` 等不存在的字段。

统一两套 JSON 的逐字段表达式规范，并把最大输出提高到 6000 Token 后，validation 集 Operator 为 95.8%，test 集为 96.7%。

由于早期测试曾暴露 test 集的失败类型，这 60 条结果应视为**工程验证**，而不是完全盲测的学术 holdout。正式论文实验还需要一批全新的、未接触过的任务。

## 实验结果

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/agent-ql-main-results.svg' | relative_url }}" alt="SQL text、SQL AST 与 Operator Plan 的准确率、平均 Token 和平均延迟对比">
  </div>
  <figcaption>图 2：60 条冻结测试任务上的结果。三种条件都获得了较高准确率，但 Operator 没有准确率优势，并在 Token 和延迟上付出明显代价。</figcaption>
</figure>

### One-shot 结果

<div class="table-scroll" markdown="1">

| 方案 | 首次准确率 | 平均 Token | 延迟 Mean | P50 | P95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| SQL text | 100.0% | 486.6 | 913.0 ms | 834.6 ms | 1525.2 ms |
| SQL AST | 100.0% | 1422.2 | 1846.8 ms | 1828.1 ms | 2760.7 ms |
| Operator Plan | 96.7% | 2094.0 | 4071.8 ms | 2773.7 ms | 10329.2 ms |

</div>

配对统计结果：

<div class="table-scroll" markdown="1">

| 对比 | 准确率差 | Bootstrap 95% CI | McNemar p |
| --- | ---: | ---: | ---: |
| SQL AST - SQL text | 0.0% | [0.0%, 0.0%] | 1.0000 |
| Operator - SQL text | -3.3% | [-8.3%, 0.0%] | 0.5000 |
| Operator - SQL AST | -3.3% | [-8.3%, 0.0%] | 0.5000 |

</div>

当前任务集存在明显的天花板效应：SQL text 和 SQL AST 都达到 100%，Operator 的两个失败中也只有一个可以靠反馈修复。因此 `p = 0.5` 不能解释为“三种方法等价”；它只说明在这个样本量下，Operator 没有展示准确率优势。

成本差异则很明确：

- Operator 平均 Token 是 SQL text 的 4.3 倍；
- Operator 平均延迟是 SQL text 的 4.5 倍；
- Operator P95 延迟约为 SQL text 的 6.8 倍。

### 分层结果

<div class="table-scroll" markdown="1">

| 层级 | SQL text | SQL AST | Operator Plan |
| --- | ---: | ---: | ---: |
| Q1 Scan / Filter | 100.0% | 100.0% | 100.0% |
| Q2 Project / Sort / Limit | 100.0% | 100.0% | 90.0% |
| Q3 Aggregate / HAVING | 100.0% | 100.0% | 100.0% |
| Q4 Join | 100.0% | 100.0% | 90.0% |
| Q5 Multi-table | 100.0% | 100.0% | 100.0% |
| Q6 Complex Expression | 100.0% | 100.0% | 100.0% |

</div>

Operator 的两个失败分别位于 Q2 和 Q4。复杂查询本身没有难住它，但“排序后要裁掉辅助列”这类投影边界反而出了错。

## 失败模式：可执行但不等价

Operator 最值得研究的失败不是语法错误，而是静默语义错误。

测试任务 `Q2-09-v1` 要求：

> Return the 5 most recent payments made by 'bank', showing payment_id, paid_at and paid_amount; break ties by payment_id ascending.

SQL text 输出与 Gold 等价：

```sql
SELECT p.payment_id, p.paid_at, p.paid_amount
FROM payments AS p
WHERE p.method = 'bank'
ORDER BY p.paid_at DESC, p.payment_id ASC
LIMIT 5
```

Operator 则生成：

```text
scan(payment_id, paid_at, paid_amount, method)
  -> filter(method = 'bank')
  -> sort(paid_at DESC, payment_id ASC)
  -> limit(5)
```

编译后的 SQL 是：

```sql
SELECT "sort_1".*
FROM (
  SELECT "filter_1".*
  FROM (
    SELECT "scan_1".*
    FROM (
      SELECT "payment_id", "paid_at", "paid_amount", "method"
      FROM "payments"
    ) AS "scan_1"
    WHERE ("scan_1"."method" = 'bank')
  ) AS "filter_1"
  ORDER BY "filter_1"."paid_at" DESC NULLS LAST,
           "filter_1"."payment_id" ASC NULLS LAST
) AS "sort_1"
LIMIT 5
```

它能够正常执行，但返回了四列：`payment_id`、`paid_at`、`paid_amount`、`method`。过滤使用的辅助列 `method` 没有被 `project` 节点裁掉。

这类错误不会触发 DuckDB 报错，因此 Agent 收不到反馈，重试机制也无法发现。相比之下，SQL 文本的 SELECT 投影天然限定了最终输出列。

另一个 Operator 失败是非法 JSON。这个错误可以由格式诊断发现，Raw 和 Structured Feedback 都成功修复。两类失败放在一起，结论很清楚：**结构化计划能很好地处理静态错误，却不会自动保证最终语义正确。**

## 受控错误注入

为了检验 Raw 和 Structured Feedback 的差异，我从各条件已经正确的输出出发，确定性地注入四类错误：

- 语法错误；
- 未知列；
- 未知表；
- 类型错误。

每个条件 24 个注入样本，每个样本分别运行 Raw 和 Structured 两个修复分支，共 144 个配对分支。

<div class="table-scroll" markdown="1">

| 方案 | 反馈 | 恢复成功率 | 平均修复次数 | 平均 Token | 平均延迟 |
| --- | --- | ---: | ---: | ---: | ---: |
| SQL text | Raw | 100.0% | 1.00 | 538.8 | 713.7 ms |
| SQL text | Structured | 100.0% | 1.00 | 582.0 | 692.2 ms |
| SQL AST | Raw | 100.0% | 1.00 | 1542.0 | 1073.2 ms |
| SQL AST | Structured | 100.0% | 1.00 | 1572.4 | 1043.3 ms |
| Operator | Raw | 100.0% | 1.04 | 1988.1 | 1623.0 ms |
| Operator | Structured | 100.0% | 1.00 | 1916.2 | 1526.2 ms |

</div>

72 个注入样本全部触发校验失败，144 个分支全部恢复。Structured Feedback 对 Operator 的 Token 和延迟略低，但样本只覆盖确定性的静态错误，而且没有显著优势。

更重要的是，SQL text 在这些错误上也几乎总能一次修复。对一个足够强的模型来说，精心设计的结构化诊断并没有显示出不可替代性。

## 为什么 Operator 没有赢

### 1. 它没有提供比 SQL 更多的信息

当前 Operator Plan 只有普通关系算子，没有引入新的语义层。它做的事情与 SQL 相同，只是把 `WHERE`、`JOIN`、`GROUP BY` 拆成更多 JSON 对象。

如果目标只是表达一条分析查询，SQL 本身已经是高密度语言。把它改写成：

```text
scan -> filter -> join -> aggregate -> sort -> project
```

不会增加数据库语义，只会增加模型必须正确生成的协议字段。

### 2. SQL AST 的能力可以留在服务端

节点 ID、字段路径、类型检查、局部 patch 和结构化诊断确实有价值，但这些能力不需要模型输出 AST。

更合理的接口是：

```text
模型输出 SQL text
  -> 服务端解析为 AST
  -> Schema Binding / 类型检查 / 权限检查
  -> 返回节点级诊断
  -> 模型修改 SQL，或由服务端对 AST 做局部 patch
  -> DuckDB
```

这样既能获得结构化校验，又不必支付整棵 AST 的输出成本。

### 3. JSON 协议天然引入额外 Token

SQL AST 的平均 Token 是 SQL text 的 2.9 倍；Operator 是 4.3 倍。这里的差异不是 Prompt 不等价造成的，而是协议本身包含大量重复信息：

- 每个字段都要一个对象；
- 每个表达式都要 `kind`、`operator`、`left`、`right`；
- 每个 Operator 节点都有 `node_id`、`op` 和输入引用；
- Join 还需要显式列出左右节点和 `output_columns`。

只要模型输出由 Token 计费，且延迟随输出长度增长，这部分成本就无法忽略。

### 4. 强模型已经能处理简单静态错误

当前任务集由自建模板构成，Schema 只有 5 张表，语义明确，没有大量相似列名、复杂业务词典和跨数据库方言。在这个范围内，DeepSeek 直接写 SQL 已经接近上限。

结构化协议擅长处理的字段不存在、语法和类型错误，对强模型来说并不是主要瓶颈。真正困难的错误是“SQL 能运行，但业务语义错了”，而 Operator 目前没有解决这类问题。

## Operator 在什么情况下仍可能有价值

这组实验否定的不是所有结构化规划，而是**把普通关系代数改写为 JSON，再要求模型输出**。

如果 Operator 要获得独立价值，至少应满足以下条件之一：

- 提供 SQL 没有直接表达的高层语义算子，例如留存率、转化率、时间粒度和业务指标；
- 将企业指标口径、权限、脱敏和资源限制编码进协议；
- 在跨引擎迁移时，一次生成计划并编译为多种后端；
- 对大型 Schema 或特定小模型，结构化约束能显著减少语义错误；
- 局部计划修复在恢复时间、回归风险或成本上明显优于 SQL 文本重写。

此外，Operator 也不一定必须使用冗长 JSON。更紧凑的 S-expression、短字段协议或工具调用参数都能降低 Token。但即使去掉了 JSON 冗余，也仍然要回答：**它比 SQL 多提供了什么价值？**

## 相关工作

结构化计划并不是一个空白方向。

- [Closing the Cross-Dialect Gap: Query Plans as a Portable Interface in Text-to-SQL](https://arxiv.org/abs/2609.33670)（[EMNLP Findings 2026](https://aclanthology.org/2026.findings-emnlp.2422/)）已经在匹配微调条件下比较 SQL 与关系代数计划两种生成目标，并研究跨方言可移植性。
- AWS 的 <a href="https://github.com/aws-samples/sample-neurosymbolic-text-to-SQL-with-symbolic-planner">https://github.com/<wbr>aws-samples/<wbr>sample-neurosymbolic-text-to-SQL-with-symbolic-planner</a> 使用 DRC、关系代数树和 SMT 求解器做形式化等价验证。
- [OmniTQA](https://arxiv.org/abs/2604.02444)（<a href="https://github.com/megagonlabs/OmniTQA">https://github.com/<wbr>megagonlabs/<wbr>OmniTQA</a>）把关系算子与 LLM 语义算子组织成可执行 DAG，重点是半结构化数据。
- [BoA-SQL](https://doi.org/10.1016/j.engappai.2025.113454) 使用 Blueprint-of-Action 树和子树重建做局部错误恢复。
- [BIRD-INTERACT](https://proceedings.iclr.cc/paper_files/paper/2026/hash/496b549556509bbb9770bf9d335c5800-Abstract-Conference.html)（<a href="https://github.com/bird-bench/BIRD-Interact">https://github.com/<wbr>bird-bench/<wbr>BIRD-Interact</a>）研究多轮数据库 Agent 交互与恢复。

这些工作说明，计划生成、计划验证、局部修复和多轮交互都已经有明确先例。一个仅包含 scan、filter、join 和 aggregate 的 JSON 包装，很难单独构成新的研究贡献。

只有当它与高层语义、治理规则和 Agent 生命周期协议结合，并证明相对 SQL 加服务端 AST 有额外收益时，才值得继续推进。

### 实验直接使用的项目与文档

- [DuckDB 文档](https://duckdb.org/docs/)：统一执行后端，并通过 `EXPLAIN` 参与字段与类型校验。
- SQLGlot：<a href="https://github.com/tobymao/sqlglot">https://github.com/<wbr>tobymao/<wbr>sqlglot</a>。SQL text 和编译后的 SQL 都通过它规范化。
- [DeepSeek API 文档](https://api-docs.deepseek.com/)：实验模型接口，本次使用 `deepseek-flash`。
- [Substrait](https://substrait.io/)：计划交换协议参考，不是模型直接输出的格式。
- DuckDB Substrait Extension：<a href="https://github.com/substrait-io/duckdb-substrait-extension">https://github.com/<wbr>substrait-io/<wbr>duckdb-substrait-extension</a>。它留作后续计划接入路径验证，本次表示层对照没有使用它。

### 后续可用的引擎、计划项目与公开基准

- BIRD-SQL：<https://bird-bench.github.io/>；GitHub 仓库为 <a href="https://github.com/AlibabaResearch/DAMO-ConvAI/tree/main/bird">https://github.com/<wbr>AlibabaResearch/<wbr>DAMO-ConvAI/tree/main/bird</a>。
- [Spider 2.0](https://spider2-sql.github.io/)：面向复杂企业级 Text-to-SQL 工作流，适合作为后续大 Schema 扩展集。
- Apache Calcite：<a href="https://github.com/apache/calcite">https://github.com/<wbr>apache/<wbr>calcite</a>；[项目文档](https://calcite.apache.org/)。
- Apache DataFusion：<a href="https://github.com/apache/datafusion">https://github.com/<wbr>apache/<wbr>datafusion</a>；[项目文档](https://datafusion.apache.org/)。
- Ibis：<a href="https://github.com/ibis-project/ibis">https://github.com/<wbr>ibis-project/<wbr>ibis</a>；[项目文档](https://ibis-project.org/)。

这些项目和基准没有改变结论范围：当前结果只对应自建测试集、自定义协议、`deepseek-flash` 和 DuckDB。

## 结论

这次实验得到的结论很直接：

1. 在 60 条测试任务和 `deepseek-flash` 上，Operator 没有提高首次准确率；
2. Operator 的 Token 约为 SQL 的 4.3 倍，平均延迟约为 4.5 倍；
3. SQL AST 和 SQL text 准确率相同，说明结构化输出本身没有带来准确率收益；
4. Operator 对静态错误有良好的校验和恢复能力，但会产生 SQL 路径没有的静默语义错误；
5. 对普通关系查询，更合理的架构是模型输出 SQL，服务端解析 AST 并提供校验、诊断和局部修改。

这次验证的意义不在于证明 Operator 永远无效，而在于尽早识别一个没有新增信息、却显著增加成本的接口。下一步如果继续研究，应该转向高层语义 Operator、权限与指标治理，或者与 SQL 服务端 AST 做严格的增量对照，而不是继续比较“JSON 关系的代数”和“文本 SQL”。

这是一次小规模工程验证。它足以支持对普通关系查询中的 JSON Operator 方案保持怀疑，但还不能替代面向真实企业负载的系统评测。
