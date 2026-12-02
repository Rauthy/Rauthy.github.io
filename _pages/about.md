---
permalink: /
title: "Backend Engineer · Agents & Data Infrastructure"
excerpt: "About me"
author_profile: true
redirect_from: 
  - /about/
  - /about.html
---

I'm Wu Chen, a backend engineer. I spend my time building the data layer of software systems — storage, indexing, and retrieval — and I'm currently focused on AI agents: building and extending agent frameworks such as Hermes and cc-connect, together with the runtime, tooling, and data components that make agents useful in practice, from memory and context management to retrieval over structured data.

I studied software engineering at Wuhan University, where I worked on database systems: LSM-tree storage engines, secondary indexes, and spatio-temporal data. That research background still shapes how I approach engineering — understand the workload, measure it, then design the simplest structure that fits.

Background
======
1. **Key-value Storage**. There are many open source key value databases, i.e., [LevelDB](https://github.com/google/leveldb) and [RocksDB](https://github.com/facebook/rocksdb). LSM tree is the key data structure in these databases. There are many optimizations in LSM tree based storage, including **memory cost(e.g., bloom filter)**, **write amplification**, **read/space amplification**, **range query**, and **secondary indexes**. LSM tree extends existing indexes in update-intensive workloads due to its intrinsic write-friendly mechanism. My earlier work focused on optimizing **secondary indexes** in LSM tree storage engines. 

2. **Agent Frameworks**. This is where my current work lives. I build and extend agent frameworks such as **Hermes** and **cc-connect** — the runtime that drives the agent loop, how tools are registered and invoked, and how sessions are persisted and resumed. Underneath, the open questions are still data questions: what state to keep, how to index it, and how to keep latency and cost predictable as context grows.

Contact Me
======
If you'd like to talk about agent infrastructure, databases, or anything in between, feel free to reach out at [kerinchanser@gmail.com](mailto:kerinchanser@gmail.com), [GitHub](https://github.com/Rauthy), or [Zhihu](https://www.zhihu.com/people/rauthy).



<!-- For more info
------
The web page is built with [academicpages](https://github.com/academicpages/academicpages.github.io). -->


<!-- 3. **Query optimization**. Query optimization is an important feature in many databases such as [PostgreSQL](https://www.postgresql.org/), [Sqlite](https://www.sqlite.org/index.html), [Spark](https://spark.apache.org/).  -->