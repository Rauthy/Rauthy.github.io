---
title: "Spooky：在 LSM-tree 压缩中同时控制写放大与空间放大"
date: 2026-12-22 09:00:00 +0800
categories:
  - Storage
tags:
  - LSM-tree
  - Spooky
  - RocksDB
  - TidesDB
  - SSD
excerpt: "解读 PVLDB 2022 论文 Spooky，并在同一个 TidesDB 引擎上做一次 10 GiB 缩小版实验，对比 Full Merge、Spooky 与 Partial Merge 的 compaction 写放大。"
---

《Spooky: Granulating LSM-Tree Compactions Correctly》是 Niv Dayan 等人发表在 PVLDB 2022 的一篇存储引擎论文。它讨论的不是 LSM-tree 常见的层数比例 `T`、内存缓冲大小或合并策略选择，而是一个更底层、但很容易被忽略的维度：**一次 compaction 到底应该合并多少数据**。

论文的结论可以概括成一句话：Full Merge 的写放大低，却需要接近两倍的临时空间；Partial Merge 的空间占用平滑，却会不断重写非重叠数据，并让冷热数据在 SSD 上交错，最终把总写放大推高。Spooky 试图在两者之间取得一个更好的平衡。

在 960 GB NVMe 的高利用率实验中，论文报告 Spooky 可以像 Partial Merge 一样容纳 644 GB 逻辑数据，同时空间放大降到 Full Merge 的一半以下，总写放大也降到 Partial Merge 的一半以下。在持续一天的高压实验里，Spooky 的总写放大进一步降到 Partial Merge 的约 1/2.5，SSD GC 开销也降到一半以下。

这篇文章分两部分。前半部分解读论文的核心机制，后半部分记录一次基于 TidesDB 的 10 GiB 缩小版验证。

## 两种现有方案的取舍

LSM-tree 把数据按年龄放在容量逐层增大的多个层级中。内存写满后，数据会 flush 到第一层；某一层达到容量后，就需要通过 compaction 把数据合并到下一层，同时丢弃旧版本。

论文把主流实现归为两类。

**Full Merge** 每次合并整层数据，Cassandra 和 HBase 都采用这种做法。它的优点是写入顺序相对完整，不会有一小段数据被反复带着重写；配合 preemptive merge 后，compaction 写放大会更低。问题是，合并最大层时，旧文件在新文件写完之前不能删除，因此最坏情况下需要同时容纳旧数据和新数据，存储利用率很难超过 50%。在 leveling 和均匀随机写入假设下，论文给出的模型是：

<div class="formula-block" role="math">Full Merge compaction WA ≈ ((T - 1) / 2) × L</div>

**Partial Merge** 则把每一层切分成多个小文件。某层达到容量后，只选择其中一个文件，与下一层中 key 范围重叠的文件合并。RocksDB 默认的 `LevelCompactionPicker` 就属于这一类，常见选择策略是 ChooseBest，也就是尽量选择与下一层重叠数据最少的文件。它的临时空间很小，但有两个代价：

1. 文件边界通常无法完美对齐。为了覆盖完整范围，compaction 会顺带重写两端并不重叠的数据，论文称之为 superfluous edge merging。
2. 不同层级、不同小文件的 compaction 会并发发生，生命周期差异很大的数据被交错写入 SSD，导致垃圾回收需要迁移更多仍然存活的数据。

Partial Merge 的 compaction 写放大模型约为：

<div class="formula-block" role="math">Partial Merge compaction WA ≈ ((T + 1) / 2) × L</div>

### 为什么 SSD 会把 compaction 写放大再放大

文件系统和 LSM-tree 看到的是逻辑块读写，但 NAND flash 的更新规则不同。NAND 通常按 page 编程、按更大的 erase block 擦除，不能原地覆盖已经写入的数据。SSD 控制器通过 FTL 把逻辑地址映射到物理 page：

- **读操作**会查映射表并读取对应 page，本身不需要擦除。读取通常不会直接产生新的 NAND 编程，但后台 GC 和 compaction 争抢带宽时，读延迟仍会变差。
- **写和覆写**必须写到一个新的空闲 page。旧版本只会被标记为失效，对应的物理空间要等到整个 erase block 被回收后才能释放。
- **Garbage Collection** 会选一个失效数据较多的 erase block，把其中仍然有效的 page 搬到新的 block，然后擦除原 block。被搬运的有效数据就是额外的 GC 写入。
- **冷热数据混合**会让 GC 很痛苦。如果一个 block 里既有很快失效的短生命周期数据，也有必须长期保留的冷数据，那么每次回收都要反复搬运那些冷数据。
- **TRIM 和高利用率**会直接影响 GC。TRIM 可以提前告诉 SSD 哪些逻辑块已经失效，省去无效搬运；而磁盘接近写满时，可用空闲 block 变少，GC 会被迫更频繁地发生。

这正是 Partial Merge 在 SSD 上代价很高的原因之一：不同层级、不同生命周期的文件并发进行小规模 compaction，写出来的数据会在物理 block 中交错。LSM-tree 层面省下的临时空间，可能换来设备层面更高的搬运量。

所以论文反复强调的总写放大公式是：

<div class="formula-block" role="math">total WA = compaction WA × GC WA</div>

也就是说，减少 compaction 次数并不一定等于减少设备写入量。如果数据在 SSD 上的物理布局变差，省下来的 compaction 写入可能又被垃圾回收还回去。

此外，论文全程使用 Dynamic Capacity Adaptation（DCA）。DCA 根据最大层当前的数据量动态收缩较小层的容量，用来限制 durable space amplification。它解决的是“旧版本何时被清掉”，而 Spooky 解决的是“一次合并哪些文件”。两者是互补关系。

下面把三种粒度放进同一个 key 空间里对照：

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/spooky-compaction-granularity.svg' | relative_url }}" alt="Full Merge、Partial Merge 与 Spooky 的 compaction 粒度对比">
  </div>
  <figcaption>图 1：Full Merge 整层合并；Partial Merge 的文件边界没有对齐，会带出两端并不重叠的数据；Spooky 按最大层边界对齐，一次只合并一个完全重叠的文件组。</figcaption>
</figure>

## Spooky 的核心设计

Spooky 是一个 compaction granulation 元策略，不是一种新的 LSM-tree 数据结构。它可以叠加在 leveling、tiering 和 lazy leveling 上，也可以与 key-value separation、硬件加速等工作组合。论文从分区结构、合并工作流、文件增删和 I/O 模式几个层面定义它。

### 1. 用最大层定义一套稳定的分区边界

Spooky 首先把最大层 `L` 切分成大小接近相等的文件，并把第 `X` 层的容量 `C_X = N_L / T^(L-X)` 作为最大层文件的大小上限。然后用最大层文件边界的 key 范围去切分从 `X` 到 `L` 的几个层。

这样一来，这些大层中的文件组就能形成“完美重叠”：同一个分组里的所有文件负责同一段 key 范围，不会出现 Partial Merge 中两端多带一截数据的问题。合并某个分组时，只触碰这个分组，也不会牵动其他分组的数据。

论文实验采用 `X = L - 2`，因此最大层每个文件的上限约为 `N_L / T²`，最大层会被切成约 `T²` 个分区。`X` 以下的小层不做这种切分，仍然只保存一个完整文件。

### 2. 一轮 compaction 的具体流程

给定一棵当前有 `L` 层的 LSM-tree，论文的 Algorithm 2 大致按下面的顺序运行：

1. **小层触发 full preemptive merge。** 在 `1` 到 `X - 1` 中，选择能容纳低层累计数据的最小目标层 `q`，把 `0` 到 `q` 层一起合并到 `q`。如果目标落到 `X`，这次操作就变成 dividing merge。
2. **Dividing merge 建立大层分区。** 合并低层数据并写入 `X` 时，不在输出端随便切文件，而是直接按照最大层 `L` 的文件边界切分，使每个输出文件最多只重叠一个最大层文件。
3. **`X` 层满后选择目标层 `z`。** 从 `X + 1` 到 `L` 中，找能容纳 `X` 到 `z` 层累计数据的最小层。如果找不到，就直接选 `L`。
4. **一次只合并一个分区。** 对每个 key 分区 `p`，只把 `X` 到 `z` 之间属于 `p` 的完全重叠文件合并到 `z`。如果 `z < L`，输出仍然按 `L` 的边界切分；如果 `z = L`，每个输出文件不超过 `C_X`。
5. **按顺序处理其余分区。** 其他分组不参与本次合并。最大层数据变化后，再检查是否需要增加或删除层，并重新计算 DCA 容量。

第 3、4 步是 Spooky 最关键的部分：它仍然可以做跨层 preemption，但把 preemption 限制在**一个完全重叠的分区内部**。因此既减少了中间层重写，又不会把整个最大层卷入一次大型 compaction。

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/spooky-partitioned-preemptive-merge.svg' | relative_url }}" alt="Spooky 的分区预合并流程与目标层选择">
  </div>
  <figcaption>图 2：当 <code>X</code> 层满时，Spooky 选择能容纳 <code>X..z</code> 数据的最小目标层 <code>z</code>，并一次只合并一个分区。若中间层放不下，<code>X</code> 与 <code>L - 1</code> 的数据会在同一次合并中直接进入 <code>L</code>，避免在中间层重写。</figcaption>
</figure>

### 3. 层增长、文件调整与倾斜负载

最大层完成一轮更新后，Spooky 还要维护树的结构：

- 如果最大层达到容量 `C_L`，新增一层 `L + 1`，把原来的最大层数据放到新的最大层；
- 如果删除较多数据，使最大层小于 `C_L / T`，就删除最大的空层并向下收缩；
- 每次层数变化后，重新用 DCA 计算较小层的容量 `C_i = N_L / T^(L-i)`，继续把 durable space amplification 限制在较低水平。

文件大小也不是固定的。倾斜删除可能让某个分区突然变小、相邻分区突然变大；Spooky 会在下一次分区合并时顺手处理这些变化：超过上限的文件拆成两个，连续多个小分区的累计大小低于上限时则合并成一个。论文强调这些调整嵌入正常合并过程，不额外增加一轮 compaction。

倾斜写入也是同样的思路。只要某个分区包含绝大多数更新，就只有这个分区需要重写，其他大分区保持不动；当新写入的 key 范围与已有文件完全不重叠时，还可以直接形成一个新的小文件，而不必把它硬塞进已有文件。Full Merge 在类似场景下往往要重写整个层或整层最大层。

### 4. Preemption、写放大模型和 `X`

低于 `X` 的层使用 Full Preemptive Merge，写放大与 Full Merge 基线基本一致。第 `X` 层负责 dividing merge，但它本身没有跨层 preemption，因此这一层上的每个条目会相对 Full Merge 多写一次。`X + 1` 到 `L` 层虽然被切成很多组，但每组内部仍然做 preemptive merge，写放大与 Full Merge 接近。

在相同的均匀随机写入模型下，论文给出的 Spooky 写放大为：

<div class="formula-block" role="math">Spooky compaction WA ≈ ((T - 1) / 2) × L + 1</div>

多出来的 `1` 就来自 dividing merge 所在层没有跨层 preemption。它解释了为什么 Spooky 的写放大不会低于 Full Merge，但仍应明显好于 Partial Merge。如果令 `X = L`，这种分区会退化掉，Spooky 也就变成 Full Merge。

`X` 是空间放大与文件数量之间的直接杠杆。`X` 越小，单次分区合并的范围越小，transient space amplification 越低，但系统需要维护的分区和文件也越多。论文的实验结果是：

- `X = L - 1` 时，瞬态空间仍然过高，实验会耗尽空间；
- `X = L - 4` 时，打开文件数过多，触发系统 1024 个文件描述符的限制；
- `X = L - 2` 在空间、文件数、元数据体积和大块顺序写入之间取得了较好的平衡。

### 5. 写入顺序与并发上限

Spooky 还有两个常被忽略的约束：

- 同一时间最多存在三类文件写入：buffer flush、小层 full preemptive merge，以及大层 partitioned merge。
- 在每一层内部按 key 顺序写入文件，之后也按相同顺序删除；在 partitioned merge 中，分区本身也按 key 顺序依次处理。

目标不是单纯减少 compaction 字节数，而是让一批连续写入的数据在未来也尽量连续失效。这样 SSD 可以整块回收空间，减少为了腾出空间而搬运冷数据的频率。

### 6. 兼容 tiered / lazy leveling，以及 RocksDB 落地

Spooky 并不是只针对 leveling。论文用参数 `G` 表示从最大层向下有多少层采用 leveling：`G ≥ L` 是纯 leveling，`G = 0` 是纯 tiering，`G = 1` 是 lazy leveling。不同合并策略只在“如何组织多层 run”上不同，Spooky 仍然沿用最大层的分区边界：

- 在 lazy leveling 中，小层可以保留多个 run；dividing merge 写入一个新的、已分区的 run，每次 partitioned merge 则从各 run 中取同一个分区的文件一起向下合并。
- 在 tiering 中，最大层也可能有多个 run；Spooky 用最大层中最老的 run 定义分区边界，每次只把一个分区的一组文件作为一个新 run 添加到最大层。

论文把 Spooky 实现为 RocksDB `CompactionPicker` 的一个子类，核心逻辑封装在一个文件里，WAL、恢复、事务和 MVCC 都不需要改动。落地时有几个工程细节：

- RocksDB 的 `rLevel 0` 是唯一允许文件 key 范围重叠的存储层。论文设置 `α = 4` 触发 compaction、`β = 4` 开始限速、`γ = 9` 停止写入等待后台完成。
- 为支持 tiered 和 hybrid 策略，一个形式上的 LSM-tree level 可以映射到多个连续的 RocksDB `rLevel`，这样每层才能容纳多个 run。
- 如果正在执行 full preemptive merge 时 `rLevel 0` 已经堆积到 `α` 个大小相近的文件，Spooky 会先做一次 `rLevel 0` 内部合并，把多个文件合成一个，避免写入长时间 stall。
- 同时最多允许三类 compaction 运行：partitioned merge、full preemptive merge 和 `rLevel 0` 内部合并。每个 compaction 仍然可以使用 RocksDB 的 sub-compaction 并行写入，所以“限制同时合并的种类”不等于只能单线程执行。
- 论文里的 Full Merge 基线并没有另写一套逻辑，而是直接复用 Spooky，只关闭 partitioned merge。

这些实现细节解释了一个常见问题：为什么单靠把 Partial Merge 的文件调大，仍然无法复制 Spooky。决定 SSD 行为的除了单次输出文件大小，还包括文件边界是否对齐、不同层的合并是否同时发生，以及写入和删除是否维持同一顺序。

## 缩小版实验：为什么必须在同一引擎里比较

论文作者通过继承 RocksDB 的 `CompactionPicker` 实现了 Full Merge 和 Spooky，但相关实现没有公开在 RocksDB 上游。本地已经有 [RocksDB v7.10.2](https://github.com/facebook/rocksdb/tree/v7.10.2)，也有实现了 Spooky 的 [TidesDB 10.2.2](https://github.com/tidesdb/tidesdb/tree/v10.2.2)。如果直接拿 RocksDB 默认 Partial Merge 与 TidesDB Spooky 比较，WAL、文件格式、缓存、后台调度和元数据都会混进结果，无法把差异归因于 compaction 策略。

因此，这次缩小版实验的核心目标不是复刻论文的绝对数值，而是在**同一个 TidesDB 引擎、同一份 workload、同一组参数**下比较三种模式：

- **Full Preemptive Merge**：关闭 partitioned merge，保留全层 preemptive merge。
- **Spooky**：使用 TidesDB 原生 Spooky 实现，设置 `X = L - 2`。
- **Partial Merge**：实验模式。优先选择压力最高的可压缩层，以类似 ChooseBest 的规则选出与下一层重叠比例最小的文件，只合并该文件与下一层重叠文件，不做跨层 preemption，输出文件上限为 64 MiB。

这里的 Partial Merge 是用于对照的简化实现，并非 RocksDB 的完整 `LevelCompactionPicker`。它可以用来观察同引擎内的策略方向，但不能把结果当成 RocksDB 的数值。

### 实验配置

测试机是 Ubuntu 22.04，8 个逻辑 CPU，15 GiB 内存。数据库放在一块通过 USB-SATA 桥连接的 SanDisk SSD PLUS 1TB 上。所有策略采用相同配置：

<div class="table-scroll config-table" markdown="1">

| 项目 | 配置 |
| --- | --- |
| 逻辑写入量 | 5 GiB 唯一随机插入 + 5 GiB 随机更新，共 10 GiB |
| 条目格式 | 16 B key + 512 B value |
| 总写入次数 | 20,336,018 |
| 大小比例 `T` | 5 |
| 内存缓冲 `B` | 64 MiB |
| DCA | 开启 |
| 数据块 | 4 KiB |
| Bloom Filter | 约 10 bits/entry |
| 压缩 | 关闭，避免压缩率影响写入体积 |
| 并发 | 1 个应用线程，16 个 compaction 线程，2 个 flush 线程 |
| Spooky 的 `X` | `L - 2` |
| 测试设备 | SanDisk SSD PLUS 1000GB，ASMedia ASM1153 USB-SATA 桥，ext4 |

</div>

### 测试 SSD 与 USB 接口限制

这次实验的数据库没有放在内置 NVMe 上，而是放在通过 USB-SATA 桥连接的 SanDisk SSD 上。连接方式会直接影响结果解释：

- **无法发送 TRIM。** ASM1153 桥接后，Linux 对该盘报告的 `DISC-MAX` 为 `0B`，`fstrim` 和 discard 都不可用。每轮实验结束后，SSD 无法真正清空已有的物理映射和 GC 状态，后一轮仍会受到前一轮残留数据的影响，因此各策略不是一个完全独立的设备状态。
- **链路性能和原生 NVMe 不同。** USB 3.0 加 SATA 3Gb/s 桥接会增加协议转换，队列深度、延迟和持续吞吐都受桥接芯片及 USB 路径限制。表中的耗时只能作为本机顺序运行时的大致参考，不能拿来和论文里的原生 NVMe 或真实线上 SSD 比较吞吐性能。
- **盘体和控制器不同。** 测试盘是 1TB SanDisk SSD PLUS，论文使用的是 960GB Samsung NVMe。两者的预留空间、SLC cache、控制器压缩和 GC 策略都不同，因此设备层数值不能直接对照。
- **没有制造高利用率压力。** 测试时 ext4 分区只有约 7% 使用率，远没有接近论文中约 800GB 物理占用、让 SSD 持续缺空闲块的状态。在这种低压力条件下，GC 写放大接近 1 是正常现象。

因此，这次实验把 USB SSD 当作同一设备上的写放大观察工具，而不是论文所用 NVMe 的等价替代品。

下面的 compaction 写放大只统计 flush 与 compaction 写入，分子不包含 WAL：

<div class="formula-block" role="math">compaction WA = (flush bytes + compaction bytes) / user payload bytes</div>

### Compaction 写放大结果

三种模式下，用户负载都是 10 GiB：

<div class="table-scroll" markdown="1">

| 策略 | Flush bytes | Compaction bytes | Compaction WA | 耗时 |
| --- | ---: | ---: | ---: | ---: |
| Full Preemptive Merge | 10,993,270,784 | 63,386,838,630 | 6.927 | 1321.0 s |
| Spooky | 10,997,255,372 | 75,268,672,716 | 8.034 | 1110.4 s |
| Partial Merge | 10,997,255,372 | 196,776,506,163 | 19.350 | 1080.2 s |

</div>

相对关系如下：

<div class="formula-block" role="math">Partial / Full   = 19.350 / 6.927 = 2.79
Spooky / Full    =  8.034 / 6.927 = 1.16
Partial / Spooky = 19.350 / 8.034 = 2.41</div>

这组结果支持论文的核心趋势：

- Full Merge 的 compaction 写放大最低，为 `6.927`。
- Spooky 比 Full Merge 高约 16%，方向与模型中多出的那一次 dividing-level 重写一致。
- Spooky 比实验用 Partial Merge 低约 58.5%。Partial Merge 因缺少跨层 preemption，文件级重复重写推高了 compaction 写放大。

需要特别注意，这里 58.5% 的改善来自 10 GiB 的缩小版工作负载和实验用 Partial 实现，不能直接对应论文在 644 GB 数据、约 800 GB 物理占用和一天高压负载下的数字。它验证的是同一引擎内的相对顺序，而不是论文实验的严格复现。

第一轮实验还保留了一组 RocksDB v7.10.2 默认 Partial Merge 的外部基线：ticker 口径为 `6.868`，按论文内部统计口径计算为 `(10.158 + 68.36) / 10.30 = 7.623`。这个结果远低于 TidesDB 的实验用 Partial Merge，也从侧面说明引擎实现差异足以盖过策略差异，因此不能与 TidesDB 的数值直接排名。

### SSD GC 计数能说明什么

论文通过操作系统写入量与 SSD 实际写入 NAND 的量，单独计算 GC 写放大。目标机没有论文使用的 960 GB Samsung NVMe，只能尝试读取外接 SanDisk 的 SMART 属性：

- 属性 241 或 Device Statistics 中的 `Logical Sectors Written` 表示主机写入量；
- 属性 233 `Total_NAND_Writes_GiB` 是 NAND 写入量的候选计数。

正式实验前先做了校准，但结果没有通过：

<div class="table-scroll" markdown="1">

| 校准写入 | 主机逻辑写入 | SMART 233 增量 | 233 / 主机写入 |
| --- | ---: | ---: | ---: |
| 10 GiB 随机数据 | 10.0019 GiB | +9 GiB | 0.900 |
| 2 GiB 全零数据 | 2.0007 GiB | +1 GiB | 0.500 |

</div>

全零数据的比值进一步下降，说明该字段可能受控制器压缩、计数语义或取整影响，不能当作线性的物理 NAND 写入计数。

实验期间三种策略的设备计数大致如下：

<div class="table-scroll" markdown="1">

| 策略 | SMART 233 增量 | 主机逻辑写入增量 | 233 / 主机写入 |
| --- | ---: | ---: | ---: |
| Full Preemptive Merge | 101 GiB | 101.294 GiB | 0.997 |
| Spooky | 89 GiB | 88.268 GiB | 1.008 |
| Partial Merge | 154 GiB | 153.631 GiB | 1.002 |

</div>

Partial Merge 的主机逻辑写入明显高于另外两者，说明更高的 compaction 写放大确实传导到了设备层写入压力。但受前述 USB 桥无法 TRIM、低利用率以及轮次之间无法重置 GC 状态的限制，这些计数仍然不能转化为可靠的 GC 写放大结论。

因此，这组计数只能作为设备层写入量的代理指标，不能用来声称测得了论文中的 GC 写放大。论文中 GC 写放大随存储利用率上升而快速增加，当前环境没有制造出这个压力条件。

## 这次验证说明了什么

实验规模虽小，但得到了三个比较确定的结论：

1. **同引擎对照是必要的。** RocksDB 与 TidesDB 的默认实现差异足以盖过策略差异。即使保留 RocksDB v7.10.2 的外部基线，也不应该把它和 TidesDB 的 Spooky 数值直接放在一起排名。
2. **Spooky 的写放大方向符合论文模型。** 在相同 TidesDB 引擎下，Full Merge 最低，Spooky 略高，Partial Merge 最高；Spooky 明显优于缺少跨层 preemption 的文件级 Partial Merge。
3. **GC 写放大仍是未完成项。** 要在当前设备上得出可靠结论，需要一块支持标准 NAND 写入计数、允许 TRIM 重置、容量足够把利用率推到较高水平且能承受长时间写入的专用 SSD。

Spooky 最值得借鉴的地方，不是“把文件切小一点”，而是把数据布局、合并粒度和 SSD 生命周期一起考虑。文件边界对齐消除了多余重写，限制并发与顺序写入减少了冷热交错，参数 `X` 又暴露了空间放大与文件数量之间的直接权衡。这也是为什么单靠调大 Partial Merge 的文件尺寸，并不能复制 Spooky 的效果。

论文原文：[Spooky: Granulating LSM-Tree Compactions Correctly](https://doi.org/10.14778/3551793.3551853)，PVLDB 15(11): 3071-3084, 2022。

## 相关项目

- RocksDB GitHub: [https://github.com/facebook/rocksdb](https://github.com/facebook/rocksdb)
- TidesDB GitHub: [https://github.com/tidesdb/tidesdb](https://github.com/tidesdb/tidesdb)
