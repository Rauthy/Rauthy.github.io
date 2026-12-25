---
title: "Origami：SIMD 归并排序的原理、实现与 Linux 复现"
date: 2026-12-25 15:00:00 +0800
categories:
  - Systems
  - Algorithms
tags:
  - SIMD
  - Sorting
  - Origami
  - MergeSort
  - C++
  - Linux
  - Performance
excerpt: "从 Sorting Network、Bitonic Sort 和 SIMD Shuffle 出发，解析 Origami 的 P1-P4 流水线与 C++ 实现，说明个人 Linux 仓库中的改造和修复，并记录 124 组 1 GiB 复现实验及与论文差异的原因。"
---

[Origami: A High-Performance Mergesort Framework](https://doi.org/10.14778/3489496.3489507) 是 Texas A&M University 的 Arif Arman 和 Dmitri Loguinov 发表在 PVLDB 2022 的论文。它研究的不是“如何把一个归并排序写成 SIMD”，而是如何让寄存器排序、缓存内归并、跨缓存归并树和多线程协作组成一条持续接近硬件上限的流水线。

论文作者的实现位于 [arif-arman/origami-sort](https://github.com/arif-arman/origami-sort)。我在此基础上做了 Linux 化和正确性修复，个人仓库位于 [Rauthy/origami-sort](https://github.com/Rauthy/origami-sort)，当前 `main` 的源码基线是 `46c6b5e`。

这篇文章分成四个部分：

1. 前置 SIMD 操作：Sorting Network、Bitonic Sort、lane 重排和 compare-exchange。
2. 论文算法原理：P1 到 P4 分别解决什么问题。
3. 代码实现：论文概念如何映射到头文件、模板和 SIMD intrinsic，以及我修改了什么。
4. 实验复现：124 组 1 GiB 实验、正确性缺陷以及为何当前结果与论文的绝对值和比例都不同。

## 模块一：前置 SIMD 操作

理解 Origami 之前，需要先区分三个经常混在一起的层次：

- **Sorting Network** 规定哪些位置需要比较，以及比较器如何连接。
- **Bitonic Sort** 提供一种构造固定排序网络的方法。
- **SIMD Shuffle / Permute** 负责把需要比较的元素摆到同一条 SIMD 指令能够处理的 lane 上。

### 1. Compare-and-swap 与 Sorting Network

排序网络的基本单元是比较交换，简称 comparator：

<div class="formula-block" role="math">CS(a, b) = (min(a, b), max(a, b))</div>

例如输入 `[8, 3]`，比较交换后得到 `[3, 8]`。QuickSort、Insertion Sort 等算法会根据数据值决定下一步执行什么；排序网络则预先固定：

1. 比较哪些位置；
2. 比较器的执行顺序；
3. 哪些比较器可以放在同一个并行阶段执行。

因此，输入长度确定后，排序网络的比较拓扑和执行路径就不依赖数据分布。它特别适合固定大小的小数组，也方便编译成无分支的 min/max 或 compare-and-blend 指令。

一个经典的 4 输入排序网络由 5 个比较器组成：

```text
(0,1), (2,3), (0,2), (1,3), (1,2)
```

输入 `[7, 2, 6, 1]` 的逐步结果如下：

```text
初始：        [7, 2, 6, 1]

(0,1) 之后：  [2, 7, 6, 1]
(2,3) 之后：  [2, 7, 1, 6]
(0,2) 之后：  [1, 7, 2, 6]
(1,3) 之后：  [1, 6, 2, 7]
(1,2) 之后：  [1, 2, 6, 7]
```

比较器的总数量和网络深度是两个概念。上面的 5 个比较器可以分成多个并行阶段，同一阶段内互不依赖的比较器可以同时执行。这正是 SIMD 能够利用的并行性。

### 2. Bitonic Sort：构造规则的并行排序网络

双调序列（Bitonic Sequence）可以理解为先单调递增、再单调递减，或者先递减、再递增的序列。例如：

```text
[1, 3, 6, 8, 7, 5, 2, 0]
```

前半段递增，后半段递减。Bitonic Merge 每次先把距离为 `n/2` 的元素比较交换，再在两个半区内部按距离 `n/4` 比较，依此类推：

```text
[1, 3, 6, 8, 7, 5, 2, 0]
     ↓ 距离 4
[1, 3, 2, 0, 7, 5, 6, 8]
     ↓ 距离 2
[1, 0, 2, 3, 6, 5, 7, 8]
     ↓ 距离 1
[0, 1, 2, 3, 5, 6, 7, 8]
```

Bitonic Sort 会递归地把相邻子序列排成一个升序、一个降序，拼成双调序列后再做 Bitonic Merge。对于 `n` 个元素，经典 Bitonic Sorting Network 有 `O(n log² n)` 个比较器，网络深度也是 `O(log² n)`。它不一定比归并排序比较少，但结构固定、阶段规则，适合 SIMD 和 GPU。

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/origami-sorting-network-bitonic.svg' | relative_url }}" alt="4 输入排序网络、8 元素 Bitonic Merge 和 SIMD 比较交换之间的关系">
  </div>
  <figcaption>图 1：排序网络描述固定比较关系，Bitonic Sort 通过距离 4、2、1 的逐轮比较把双调序列排序；Shuffle/Permute 用于把这些比较映射到 SIMD lane 上。</figcaption>
</figure>

### 3. SIMD 寄存器、lane 与 Shuffle / Permute

以 AVX2 的 256-bit 寄存器为例，一个寄存器可以容纳 8 个 32-bit 整数，每个位置称为一个 lane：

```text
YMM register，256 bit

+------+------+------+------+------+------+------+------+
| lane0| lane1| lane2| lane3| lane4| lane5| lane6| lane7|
+------+------+------+------+------+------+------+------+
|   1  |   3  |   2  |   0  |   7  |   5  |   6  |   8  |
+------+------+------+------+------+------+------+------+
```

一条 SIMD 指令可以同时对 8 个 lane 执行加法、比较、min 或 max。但 Sorting Network 规定的是逻辑位置 `(i,j)` 的比较，数据在实际寄存器中未必处在同一列，所以需要 Shuffle、Permute 和 Blend：

```text
A = [1, 3, 2, 0, 7, 5, 6, 8]
B = [7, 5, 6, 8, 1, 3, 2, 0]

逐 lane 执行：
min(A, B) = [1, 3, 2, 0, 1, 3, 2, 0]
max(A, B) = [7, 5, 6, 8, 7, 5, 6, 8]
```

这里的 `B` 是把 `A` 的前后两个 128-bit 半区交换得到的。按排序方向选择 min 或 max 后，可以继续对每个半区做距离 2、1 的比较。

需要区分三类操作：

- `shuffle`：按固定控制码交换或选择元素，例如 `_mm256_shuffle_epi32`。
- `permute`：按索引向量重排元素，例如 `_mm256_permutevar8x32_epi32`、`_mm256_permute2x128_si256`。
- `blend`：根据 mask 从两个向量中逐 lane 选择，例如 `_mm256_blendv_epi8`。

AVX2 的许多 shuffle 指令只在 128-bit 半区内工作，不能随意跨半区交换元素。这正是 Origami 要专门实现 `diag_exchange`、`transpose` 和 AVX2 专用 permute 的原因。

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/origami-simd-lane-shuffle.svg' | relative_url }}" alt="AVX2 中重排前后向量、逐 lane 比较以及 min/max 结果的数据态图">
  </div>
  <figcaption>图 2：先把前 4 个 lane 与后 4 个 lane 对齐，再通过一条 min 和一条 max 指令并行完成 8 组比较。</figcaption>
</figure>

### 4. 三者与 Origami 的关系

可以把它们概括成：

> Sorting Network 决定“比较谁”，Bitonic Sort 决定“如何构造比较网络”，SIMD Shuffle / Permute 决定“如何把数据放到正确位置”。

Origami 的 Tiny Sorter 使用排序网络和矩阵式列排序，但并不等于把每个寄存器单独跑一遍 Bitonic Sort。它会同时占用 `R` 个寄存器，把数据看成 `R × W` 矩阵，在矩阵列、矩阵行和寄存器之间安排比较与重排，从而生成远长于单个寄存器宽度的有序 run。

## 模块二：论文算法原理

### 1. 符号和四阶段流水线

论文用以下符号描述算法：

<div class="table-scroll" markdown="1">

| 符号 | 含义 |
| --- | --- |
| `N` | 待排序元素总数 |
| `C` | 约能放入 L2 缓存的有序流长度 |
| `T` | 线程数 |
| `W` | 每个 SIMD 寄存器容纳的元素数 |
| `R` | 可同时使用的向量寄存器数 |
| `B` | 单个元素位数，例如 32、64 或 128 |
| `m` | P1 生成的有序 run 长度 |
| `k` | P3/P4 的多路归并宽度 |

</div>

整个排序分为 P1 到 P4 四个阶段：

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/origami-pipeline-dataflow.svg' | relative_url }}" alt="Origami 四阶段流水线的数据态示例">
  </div>
  <figcaption>图 3：输入 `[8, 3, 5, 1, 7, 2, 6, 4]` 依次经过 P1 的二元 run、P2 的 L2 块、P3/P4 的最终归并，每个数字格的位置变化都直接画在图中。</figcaption>
</figure>

### 2. P1：寄存器内 Tiny Sorter

P1 的目标是在 CPU 寄存器中尽快生成长度为 `m` 的有序 run。传统 SIMD 排序通常只使用 `W` 个寄存器组成 `W × W` 矩阵，排序后每列长度仍是 `W`。Origami 则同时占用 `R` 个寄存器，处理 `R × W` 个元素：

1. 把输入装入 `R` 个寄存器，形成 `R × W` 矩阵；
2. 对每一列执行 `csort`；
3. 通过 `mcmerge` 做列主序矩阵归并；
4. 到达阈值后转置成行主序；
5. 用 `mrmerge` 继续归并；
6. 把整个寄存器矩阵写回内存，生成一个更长的 run。

`csort` 对矩阵的每一列运行同一个固定排序网络。寄存器中的 8 个 lane 可以同时作为 8 个独立的列进行排序，因此一次向量 min/max 实际上并行处理 8 列。

`mcmerge` 合并两个已经按列主序有序的矩阵。它使用 `cswap` 对列执行排序网络，并在轮次之间通过 shuffle/permute 改变半列的位置。矩阵越大，网络深度越高；因此 `mcmerge` 适合较小的列宽度，到某个阈值后切换到行主序的 `mrmerge` 更快。

`mrmerge` 对行主序矩阵做归并。基本步骤是反转第二个矩阵的每一行、对上下堆叠的矩阵做 `cswap`、再对结果中的每一行排序。对于 SSE/AVX2，代码通过“转置、排序、再转置回来”实现行排序；AVX-512 可以直接使用掩码指令减少转置。

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/origami-p1-register-matrix.svg' | relative_url }}" alt="P1 中 R 为 4、W 为 2 的寄存器矩阵在 csort、mcmerge、转置和 mrmerge 后的数据变化">
  </div>
  <figcaption>图 4：`R=4、W=2` 的寄存器矩阵从 `[8,3] [5,1] [7,2] [6,4]` 开始，经过列排序、列主序合并、转置和行主序合并，最终得到单个有序 run `[1..8]`。</figcaption>
</figure>

P1 并不是 run 越长越好。论文给出的代价函数是：

<div class="formula-block" role="math">f(m) = Smerge / S1(m) - log2(m)</div>

其中 `S1(m)` 是生成 `m` 长度 run 的速度，`Smerge` 是 P2 二路归并速度。增大 `m` 会减少后续归并层数，但矩阵越大，网络深度、转置和寄存器压力也越高。因此代码为不同 SIMD 架构和元素宽度分别选定 `_P1_N`。

### 3. P2：缓存内无分支二路归并

P1 结束后，L2 缓存块被切成许多长度为 `m` 的有序 run。P2 在缓存中连续做二路归并，把这些 run 合成一个 L2 规模的块。

二路归并的核心是 `rswap(a,b)`。给定两个已经排序的 SIMD 寄存器，`rswap` 把它们重新排列，使 `a` 保存两者中最小的 `W` 个元素，`b` 保存最大的 `W` 个元素，而且两个寄存器仍各自有序。把 `k` 个寄存器从 A 流、`k` 个寄存器从 B 流加载出来后，运行一个大小为 `2k` 的 merge network：

1. 输出最小的 `k` 个寄存器到结果 C；
2. 保留最大的 `k` 个寄存器；
3. 比较两条输入流当前队首；
4. 从队首较小的一侧重载 `k` 个寄存器；
5. 重复直到某条流耗尽，再排空剩余数据。

传统实现用 `if (*A < *B)` 决定从哪条流加载，长输入上容易出现分支预测失败。Origami 使用 `loadFrom` 和 `opposite` 两个指针，用条件移动交换指针，避免数据相关分支。论文把这种方法称为 `bmerge_v3`。

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/origami-p2-branchless-merge.svg' | relative_url }}" alt="P2 中 A 和 B 两路有序流在四轮处理后的寄存器、保留区和输出区数据状态">
  </div>
  <figcaption>图 5：`A=[1,3,5,8]` 与 `B=[2,4,6,7]` 的四轮归并。每轮只输出排序槽的一半，另一半留在寄存器中与下一批窗口继续合并。</figcaption>
</figure>

单个 merge network 内部相邻操作有依赖，流水线会出现停顿。Origami 在同一个线程里同时处理多对独立的输入流，把多个 network 的 `rswap` 交错发射，提高指令级并行。这就是 `_P2_MERGE_UNROLL` 的作用。

标量路径还有一个优化：因为每次只需要输出最小的 `k` 个寄存器，保留的 `k` 个寄存器不需要完全有序。利用 zero-one principle，可以删掉部分只涉及后半区寄存器的交换，例如 `k=4` 时从 9 次 swap 降到 8 次，`k=8` 时从 25 次降到 20 次。SIMD 寄存器内部还有多个 lane，所以这个裁剪通常不能直接用于向量版本。

### 4. P3：驻留 L2 的四路归并树

进入 P3 后，数据不再能完整放进单块缓存。若继续二路归并，每轮都要完整读写一遍主存，内存流量会随层数增长，多线程时很容易提前打满内存带宽。

如果把宽度从 2 增加到 `k`，跨缓存层级的轮数由 `log2(N/C)` 降到 `logk(N/C)`，理论流量减少约 `log2(k)` 倍。Origami 的 mtree 使用四路归并节点：

- 叶节点直接读取外部有序流；
- L1 级内部节点使用很小的缓冲，例如 32 个元素；
- 靠近根部的节点使用更大的 L2 缓冲，例如 1024 个元素；
- 根节点把最终结果写入上层缓冲区；
- 每个四路节点内部复用 P2 的 `bmerge_v3` 归并内核。

树宽度必须是 4 的幂，或者 2 乘 4 的幂。`MergeTreeEven` 处理 4、16、64 路，`MergeTreeOdd` 处理 8、32、128 路。每一层的 `k` 不必固定，代码会根据 `min_k`、线程数和剩余层数选择当前归并宽度。

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/origami-p3-merge-tree.svg' | relative_url }}" alt="P3 中 8 条叶流、两个四路节点、根节点以及零值和 INT64_MIN guard 的数据态图">
  </div>
  <figcaption>图 6：8 条叶流先由两个四路节点生成 `[1..4]`、`[9..12]` 和 `[5..8]`、`[13..16]` 两批缓冲，再由根节点合成完整有序序列。右侧同时展示 `-5` 与旧零值 guard 的比较错误。</figcaption>
</figure>

在代码实现中，P3 还可以配置成普通二路归并。当 `min_k=2` 时继续使用 `merge_series`；只有在 `min_k>2` 时才构建 `MergeTree`。

### 5. P4：线程协作的最终归并

当剩余有序流数量不足以让每个线程独立拿一条流时，就需要 P4。Origami 不会简单按元素数量把每条流切成同样长度，因为不同流的数据分布和实际合并成本可能不同。

`Partition_Ptrs` 维护每条流当前的左界、右界和候选切点，反复找到：

- 所有切点左侧元素的最大值 `lmax`；
- 所有切点右侧元素的最小值 `rmin`。

如果 `lmax < rmin`，当前所有切点就是全局有序的合法分区边界。否则，算法缩小产生冲突的两条流的区间并重新取中点，直到边界满足条件。

P4 先建立 `T` 个粗分区，再在粗分区内部继续切分，最终得到 `16T` 个小任务。每个任务对应一组流切片，放入共享 `jobQueue`，线程完成自己的分区后从队列领取任务，用 M 路归并树把切片写到最终数组的互不重叠区间。

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/origami-p4-partitioning.svg' | relative_url }}" alt="P4 中 4 条有序流的切分矩阵、4 个任务和连续输出区间">
  </div>
  <figcaption>图 7：4 条有序流按分区着色，同一列切片进入一个 Job；4 个 Worker 从共享队列取任务，分别写出 `[1,2,3]`、`[4,5,6]`、`[7,8,9]` 和 `[10,11,12]`。</figcaption>
</figure>

多线程实现还处理了超线程调度：物理核线程先执行 P1/P2，完成事件触发后，额外的逻辑线程再加入 P3/P4。线程通过 affinity 绑定 CPU，避免迁移带来缓存失效。

## 模块三：代码实现原理

### 1. 代码结构

论文中的概念在仓库中的对应关系如下：

<div class="table-scroll" markdown="1">

| 论文概念 | 主要文件 | 关键实现 |
| --- | --- | --- |
| 类型和编译配置 | `Origami/commons.h`、`Origami/config.h` | `Itemtype`、`Regtype`、P1/P2/P3 参数 |
| P1 Tiny Sorter | `Origami/sorter.h` | `phase1_sort`、`in_register_sort*`、`mcmerge*`、`mrmerge*` |
| P2 无分支归并 | `Origami/merger.h`、`Origami/merge_networks.h` | `mergebl2_vectorized*`、`rswap`、merge network |
| P3 归并树 | `Origami/merge_tree.h` | `Merge4Way`、`MergeTreeEven`、`MergeTreeOdd` |
| P4 并行分区 | `Origami/Partition.h`、`Origami/sorter.h` | `Partition_Ptrs`、任务队列、Phase 4 |
| SIMD 后端 | `Origami/*_utils.h` | Scalar、SSE、AVX2、AVX-512 的 load/store/swap/shuffle |
| 数据生成 | `Origami/writer.h` | D1-D9 生成器 |
| Linux 平台层 | `Origami/platform.h` | mmap、Event、Barrier、原子操作、CPU affinity |
| Benchmark | `Origami/bench_sort.cpp` 等 | 端到端与阶段测试 |
| 测试 | `tests/` | CTest、回归测试、覆盖率门禁 |

</div>

### 2. 编译期类型和参数

Origami 用两组编译宏把类型和算法参数固定下来：

- `REG_TYPE=0/1/2/3`：Scalar、SSE、AVX2、AVX-512。
- `KEY_TYPE=0/1/2`：32 位 `ui`、64 位 `i64`、128 位 `KeyValue<i64,i64>`。

`W = sizeof(Reg) / sizeof(Item)` 决定每个寄存器能容纳多少个元素。`_P1_NREG` 控制 P1 同时占用的寄存器数，`_P1_N` 是最终 run 长度，`_P1_SWITCH` 是 `mcmerge` 切换到转置和 `mrmerge` 的阈值。P2/P3 的展开数和归并树缓冲也都在 `config.h` 中按架构配置：

<div class="table-scroll config-table" markdown="1">

| 架构 / 元素 | W | P1_NREG | P1_N | P1_SWITCH | P2 展开 | MT L1 / L2 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Scalar / 32 | 1 | 8 | 8 | 8 | 1 | 4096 / 4096 |
| Scalar / 64 | 1 | 8 | 8 | 8 | 1 | 1024 / 1024 |
| Scalar / 64+64 | 1 | 16 | 16 | 16 | 1 | 1024 / 1024 |
| SSE / 32 | 4 | 32 | 32 | 32 | 2 | 4096 / 4096 |
| SSE / 64 | 2 | 32 | 32 | 32 | 2 | 32 / 1024 |
| SSE / 64+64 | 1 | 32 | 16 | 16 | 2 | 32 / 1024 |
| AVX2 / 32 | 8 | 32 | 256 | 64 | 3 | 32 / 1024 |
| AVX2 / 64 | 4 | 32 | 128 | 32 | 3 | 32 / 1024 |
| AVX2 / 64+64 | 2 | 32 | 32 | 32 | 3 | 32 / 1024 |
| AVX-512 / 32 | 16 | 64 | 1024 | 64 | 3 | 32 / 1024 |
| AVX-512 / 64 | 8 | 64 | 512 | 64 | 3 | 32 / 1024 |
| AVX-512 / 64+64 | 4 | 128 | 512 | 64 | 3 | 32 / 1024 |

</div>

代码将 L2 块大小定义为：

<div class="formula-block" role="math">_P2_N = (L2_BYTES / 2) / sizeof(Itemtype)</div>

所以 32 位元素的一个缓存块约有 13 万个元素，64 位元素约有 6.5 万个元素，128 位键值对约有 3.2 万个元素。

### 3. P1 的矩阵排序代码

`phase1_sort<Item, Reg, N, _SWITCH>` 先加载 `N` 个元素对应的寄存器组，然后：

1. 先对 8 个寄存器一组执行 8 输入排序网络，完成初始 `csort`；
2. 依次执行 `mcmerge8x8`、`mcmerge16x16`、`mcmerge32x32`、`mcmerge64x64`；
3. 调用 `transpose_large` 把列主序变为行主序；
4. 按 `W` 和 `_SWITCH` 重排寄存器；
5. 用 `mrmerge2R` 到 `mrmerge128R` 完成剩余长度的归并；
6. 按寄存器顺序写回 `P1_INC = P1_NREG × W` 个元素。

标量寄存器数量不足，无法同时维护 32 个通用寄存器，因此代码另有 `sort8_kv_scalar`、`sort16_kv_scalar`、`sort32_kv_scalar`、`sort64_kv_scalar`。128 位键值对在标量路径中拆成 key/value 两个 `i64` 组，每轮比较只生成一次 key 比较结果，然后同时交换两个字段。

### 4. P2 的无分支归并代码

向量版归并由 `mergebl2_vectorized` 和带 `_2x`、`_3x`、`_4x`、`_8x`、`_16x` 后缀的函数实现。核心逻辑可以压缩成：

```cpp
bool first = *loadFrom < *opposite;
Item* tmp = first ? loadFrom : opposite;
opposite = first ? opposite : loadFrom;
loadFrom = tmp;

load(next, loadFrom);
loadFrom += INC;
```

这里没有数据相关的 `if` 分支，编译后可以变成几条条件移动。`loadFrom` 始终表示下一次加载应该来自哪条流，`opposite` 保存另一条流的当前位置。每次 merge network 输出最小的一半寄存器，保留最大的一半，然后根据两个流队首决定下一次填充哪边。

P2 内部的 store 使用普通 `_mm_store_*`，让输出留在缓存中供下一轮归并使用。P3/P4 的 `STREAM=true` 会改用 `_mm_stream_*`，减少大数组写出时的缓存写分配。

### 5. P3 和 P4 的实现

`merge_tree.h` 把四路节点封装成 `Merge4Way<Reg, Item>`，每个节点保存 L1/L2 缓冲指针、当前读取位置、碰撞时保留的寄存器以及 exhausted 状态。建树流程依次执行：

1. 叶节点把四条输入流合并到 L1 缓冲；
2. 父节点继续合并子节点输出；
3. 根节点写入调用者提供的目标缓冲区；
4. 当某个子缓冲耗尽时，调用 `RefillNode` 递归补充。

`MergeTreeEven` 的层数是 4 的幂；`MergeTreeOdd` 先把树分成左右两半，最后再用一个 root 节点归并两个输出流。归并树中 `_P1_NREG` 和 `_P2_MERGE_UNROLL` 来自 P1/P2 的最优值，但不同层会重新选择 `current_way`。

多线程 P3 把每层任务放入 `phase3_Q`。P1/P2 完成一个块就向 `phase3_Q[0]` 放入一个 job id。线程从当前层队列取出 `phase3_way` 个 id，合并后把新 id 放入下一层。P4 则使用 `barrier` 同步所有线程，再并行调用 `Partition_Ptrs`，把切分结果放入 `jobQueue`。

### 6. SIMD 后端的比较实现

上层算法只调用 `origami_utils::swap`、`rswap`、`load`、`store`、`shuffle`、`transpose`，具体指令由 `if constexpr` 分发到四个后端：

<div class="table-scroll" markdown="1">

| 后端 / 元素 | 比较交换实现 |
| --- | --- |
| Scalar | `MIN/MAX` 三元表达式，依赖编译器生成比较与 `cmov` |
| SSE / 32 | `_mm_min_epu32` / `_mm_max_epu32` |
| SSE / 64 | `_mm_cmpgt_epi64` + `_mm_blendv_epi8` |
| SSE / 64+64 | 比较 key，复制掩码到整对 key/value 后 blend |
| AVX2 / 32 | `_mm256_min_epu32` / `_mm256_max_epu32` |
| AVX2 / 64 | `_mm256_cmpgt_epi64` + `_mm256_blendv_epi8` |
| AVX2 / 64+64 | key 比较掩码复制到两个 64-bit 字段 |
| AVX-512 / 32、64 | 原生 mask min/max 和 mask blend |
| AVX-512 / 64+64 | `_mm512_mask_cmpgt_epi64_mask` 产生 key 掩码，再同步交换 key/value |

</div>

SSE/AVX2 没有 64 位整数 min/max 指令，只能先 compare 产生全 0/全 1 掩码，再用 blend 选择。128 位键值对更麻烦：比较结果只针对 key，交换时必须把同一个掩码应用到 key 和 value 两个 64-bit lane，否则会得到 key 和 value 来自不同元素的错误结果。

<figure class="diagram-figure">
  <div class="diagram-figure__viewport">
    <img src="{{ '/images/origami-simd-rswap.svg' | relative_url }}" alt="SIMD 逐 lane swap、rswap 全局交错分割以及 32 位、64 位和 KeyValue 的 mask 数据态示例">
  </div>
  <figcaption>图 8：两个向量先逐 lane 比较，再通过 rswap 把全局最小的 4 个元素集中到 `a'`，最大的 4 个集中到 `b'`；KeyValue 必须使用同一 mask 成对交换 key/value。</figcaption>
</figure>

### 7. 个人 Linux 仓库的改造

原始仓库包含 Visual Studio 解决方案，整体偏向 Windows。为了在当前 Linux 机器上编译和验证，我在 [Rauthy/origami-sort](https://github.com/Rauthy/origami-sort) 做了以下修改：

1. **移除 Windows 工程，改为 Linux-only CMake。**
   `CMakeLists.txt` 要求 Linux、x86-64、GCC/Clang 和 C++17；通过 `ORIGAMI_REG_TYPE` 和 `ORIGAMI_KEY_TYPE` 选择四种 SIMD 后端和三种元素类型；自动加入 `-mavx2`、`-mavx512f/bw/dq/vl` 等参数。

2. **增加 POSIX 平台层。**
   `platform.h` 使用 `mmap/munmap` 分配大块内存，用 `std::mutex + condition_variable` 实现 `Event` 和 `Barrier`，用 GCC/Clang 原子内建函数实现 job counter，用 `pthread_setaffinity_np` 绑定线程。

3. **增加独立测试和覆盖率门禁。**
   `tests/test_origami.cpp` 覆盖平台层、Partition_Ptrs、向量归并、各种 merge network、MergeTree 和端到端单/多线程排序。`tests/coverage.py` 用 gcov 统计头文件行覆盖率，当前阈值是 80%，实测为 86.9%。

4. **修复 64 位有符号负数的正确性缺陷。**
   `MergeTree` 给每个缓冲区后面预留了 64 字节保护槽，但原代码没有初始化这些字节。Linux 的匿名 `mmap` 和 benchmark 的 `memset` 会让它们默认为 0。归并根节点的读指针在一次迭代后会先前进再比较下一项，相当于把 0 当作“流已结束”的哨兵。无符号 32 位键和非负键恰好不会触发错误；64 位有符号键出现负数时，0 可能大于真实键，指针会提前切换，导致全局逆序。

   修复方式是在 `MergeTree` 划分缓冲时，为 `ui` 填充 0，为 `i64` 和 `KeyValue<i64,i64>` 填充 `INT64_MIN`。同时增加 `tests/test_origami_i64.cpp`，构造跨正负区间并包含重复段的输入，直接覆盖 `min_k=4` 归并树路径。

<div class="table-scroll" markdown="1">

| 个人仓库改造 | 结果 |
| --- | --- |
| Linux-only CMake + SIMD 编译矩阵 | Scalar、SSE、AVX2、AVX-512 均可编译运行 |
| POSIX 平台层 | 原有 barrier、event、线程亲和和临时缓冲接口可继续工作 |
| 独立测试模块 | CTest 5/5 通过 |
| 行覆盖率门禁 | 86.9% >= 80% |
| 64 位负值重复段修复 | 原先 16 组 D7/D8 失败设置全部重新通过 |

</div>

## 模块四：实验复现与差异分析

### 1. 论文环境和当前测试机并不等价

论文实验使用：

- Intel Core i7-7820X Skylake-X，8 个物理核；
- 全核固定 4.7 GHz，AVX-512 时固定 4.3 GHz；
- 1 MB L2、32 GB DDR4-3200 四通道；
- Windows Server 2016、Visual Studio 2019；
- 1 GB 数据集，D1-D9 九种分布，以及最多 8 核并行扩展性。

当前测试机使用：

- Intel Core i5-11320H，4 个物理核 / 8 个逻辑线程；
- 最高 4.5 GHz，`powersave` 调频，没有固定频率；
- 每核 L2 1.25 MiB、共享 L3 8 MiB、15 GiB 内存；
- Ubuntu 22.04、GCC 11.4，编译参数为 `-O3 -DNDEBUG`；
- 平台功耗限制约为 20W，实验期间封装温度达到 82-94°C，风扇最高约 4228 RPM；
- 并行实验的 8 线程是 4 个物理核上的超线程，不是论文的 8 个物理核。

这些差异会直接影响最后的结果解释。尤其是移动平台 20W 功耗限制、持续发热和双通道内存，会让 AVX-512 和 4/8 线程实验比固定频率的 140W 桌面平台更容易进入降频和内存瓶颈。

### 2. 实验方法

我复现的是论文中与端到端性能直接对应的两张表：

- Table 12：1 GiB 输入，32 位、64 位和 64+64 键值对，Scalar/SSE/AVX2/AVX-512，D1-D9 九种分布；
- Table 13：1 GiB 均匀随机输入，1/2/4/8 线程下的并行扩展性。

每次测量使用 `min_k=4`，benchmark 默认重复 3 次，每次排序后检查相邻元素是否逆序。D1-D9 生成器如下：

<div class="table-scroll" markdown="1">

| 编号 | 分布 |
| --- | --- |
| D1 | Mersenne Twister 均匀随机 |
| D2 | 全部相同 |
| D3 | 已排序 |
| D4 | 逆序 |
| D5 | 几乎有序，每 7 个键设为最大值 |
| D6 | Pareto 分布 |
| D7 | 重复键连续段，长度由 D6 生成 |
| D8 | D7 随机打乱 |
| D9 | Fibonacci 序列，溢出后回绕 |

</div>

### 3. 初始复现发现的正确性问题

最初执行 124 组实验时，有 108 组正确，16 组失败。失败全部集中在 64 位 `i64` 和 64+64 键值对的 D7/D8，Scalar、SSE、AVX2、AVX-512 都会触发。

原因不是 SIMD 比较错误，也不是数据生成器本身的问题，而是前面提到的 `MergeTree` 保护槽问题。D7/D8 的生成器把 `ui64` LCG 状态直接写入有符号 `i64`，因此会产生负数，恰好触发了“0 被当作最小哨兵”的错误。分段验证结果是：

- P1 正确；
- P2 正确；
- 普通二路 `merge_series` 正确；
- 只有 `min_k=4` 使用的 `MergeTree` 会失败；
- 同一份数据改成 `min_k=2` 立即通过。

修复保护槽后，原先 16 组设置全部通过。新增的 64 位有符号重复段回归测试进入 CTest，覆盖率达到 86.9%。

### 4. 单线程结果

修复后，9 个分布的单线程均值如下：

<div class="table-scroll" markdown="1">

| 架构 | 键 | 当前均值 (M/s) | 论文均值 (M/s) | 当前 / 论文 |
| --- | ---: | ---: | ---: | ---: |
| Scalar | 32 | 34.02 | 48.89 | 69.6% |
| Scalar | 64 | 37.85 | 44.78 | 84.5% |
| Scalar | 64+64 | 26.69 | 25.67 | 104.0% |
| SSE | 32 | 78.14 | 90.67 | 86.2% |
| SSE | 64 | 43.82 | 49.67 | 88.2% |
| SSE | 64+64 | 29.70 | 34.56 | 85.9% |
| AVX2 | 32 | 107.42 | 125.67 | 85.5% |
| AVX2 | 64 | 39.10 | 47.89 | 81.7% |
| AVX2 | 64+64 | 27.84 | 34.11 | 81.6% |
| AVX-512 | 32 | 128.94 | 147.22 | 87.6% |
| AVX-512 | 64 | 59.45 | 63.89 | 93.1% |
| AVX-512 | 64+64 | 19.97 | 26.22 | 76.1% |

</div>

AVX-512 仍是本机最快的单线程配置。32 位键达到论文同分布均值的约 87.6%；64 位键达到 81.7%-93.1%；64+64 键值对的范围是 76.1%-104.0%。

这些均值有一个重要边界：原始 108 组有效结果先完成，随后修复后的 16 组 D7/D8 重跑时，测试机上残留了一个占用 99.9% 单核的测试进程。正确性结果不受影响，但这 16 组的速度可能因功耗、温度和线程抢占而偏低。因此，Table 12 中含 D7/D8 的均值只适合观察量级，最终比例需要在清理环境后重跑。

### 5. 并行扩展性

1 GiB 随机键的当前速度如下：

<div class="table-scroll" markdown="1">

| 架构 | 1 线程 | 2 线程 | 4 线程 | 8 线程 |
| --- | ---: | ---: | ---: | ---: |
| Scalar 当前 (M/s) | 15.77 | 29.76 | 39.35 | 52.22 |
| Scalar 论文 (M/s) | 47 | 74 | 147 | 282 |
| SSE 当前 (M/s) | 53.15 | 94.32 | 112.82 | 136.27 |
| SSE 论文 (M/s) | 91 | 179 | 352 | 687 |
| AVX2 当前 (M/s) | 90.97 | 156.16 | 188.98 | 229.02 |
| AVX2 论文 (M/s) | 126 | 248 | 495 | 950 |
| AVX-512 当前 (M/s) | 118.44 | 223.90 | 242.56 | 275.42 |
| AVX-512 论文 (M/s) | 149 | 286 | 565 | 1062 |

</div>

本机 1/2 线程的 AVX-512 分别达到论文的 79.5% 和 78.3%，4 线程降到 42.9%，8 线程只有 25.9%。本机 4 线程加速比为 2.05-2.50 倍，论文 4C 为 3.13-3.93 倍。原因不是并行代码本身：本机只有 4 个物理核、8 MiB L3，8 线程是超线程，而且移动平台的功耗和内存带宽在 4 线程时就已接近饱和。

### 6. 为什么绝对值和比例都不同

不能简单用一个系数把论文表格缩放到当前机器。不同架构和元素宽度的瓶颈不同，缩放比例也会不同：

<div class="table-scroll" markdown="1">

| 比较项 | 当前结果 | 论文结果 |
| --- | ---: | ---: |
| 32 位 AVX-512 / SSE | 1.65× | 1.62× |
| 32 位 SSE / Scalar | 2.30× | 1.86× |
| 32 位 AVX2 / Scalar | 3.16× | 2.57× |
| 64+64 AVX-512 / SSE | 0.672× | 0.759× |
| 64+64 SSE / Scalar | 1.113× | 1.346× |
| 32 位 Scalar 快慢分布比 | 2.93× | 约 1.11× |

</div>

**第一，功耗和频率策略不同。** 论文是固定频率的 140W 桌面平台，当前机器是 20W 级移动平台并采用 `powersave`。AVX-512 的功耗和降频触发更明显，标量和 SIMD 的相对速度因此无法保持论文比例。

**第二，GCC 与 Visual Studio 的代码生成不同。** 标量归并依赖编译器把指针选择编译成 `cmov`，GCC 的寄存器分配和条件移动生成与 MSVC 差异较大，所以当前 Scalar/32 只有论文的 69.6%。128 位键值对还要同时移动 key/value 并复制 mask，GCC 在 AVX-512/64+64 上只达到论文的 76.1%。

**第三，代码参数是为 Skylake-X 调优的。** `L2_BYTES` 固定为 1 MiB，`_P1_N`、`_P1_SWITCH`、P2/P3 展开数也来自论文机器。当前机器的每核 L2 是 1.25 MiB，共享 L3 是 8 MiB，不是同一缓存层级。改变 `min_k`、输入大小或展开参数时，不同架构的收益自然不同。

**第四，D7/D8 的访存模式差异被放大。** D7 的重复键连续段让归并过程长时间从同一条流读取，顺序访问和预取更友好；D8 随机打乱后两条流频繁交替，对缓存延迟和指针推进更敏感。当前 Scalar/64 的 D7 为 45.14 M/s、D8 为 26.46 M/s，论文则是 45/43 M/s。这不是 D8 的算法复杂度更高，而是 GCC 标量实现、缓存访问模式和功耗约束的叠加。

**第五，修复后的 16 组重跑受测量环境干扰。** 残留测试进程占用 99.9% 单核，与修复后的 D7/D8 重跑重叠。正确性结论是稳定的，但速度数据需要清理环境后复测。

因此，当前实验适合验证以下结论：

- 论文的四阶段流水线和四种 SIMD 后端能够编译运行；
- 修复保护槽后，124 组实验全部通过正确性检查；
- AVX-512 是本机最快的单线程和并行配置；
- 多线程收益受物理核、缓存和内存带宽限制，无法复制论文 8 核平台的线性扩展。

但当前实验不适合用来做论文绝对值的严密复现。要比较“论文中同等级硬件上的实现差距”，需要使用接近 8 核 Skylake-X、固定频率和四通道内存的 Linux 环境；要比较“当前机器内部策略比例”，则应先针对本机重新调优 P1、P2 和 `L2_BYTES`，并固定 CPU 核、清理后台任务、控制温度和运行顺序。

## 相关项目与资料

- 论文：[Origami: A High-Performance Mergesort Framework](https://doi.org/10.14778/3489496.3489507)
- 论文作者实现：https://github.com/arif-arman/origami-sort
- 个人 Linux 仓库：https://github.com/Rauthy/origami-sort
- 个人仓库最新修复提交：`46c6b5e Fix signed MergeTree guards and add regression tests`

复现实验中最重要的工程经验不是某一个 intrinsic 的写法，而是：算法、编译器、缓存层级、调频和测量环境必须一起解释。否则相同代码在不同机器上不仅速度不同，连不同实现之间的比例也会发生明显漂移。
