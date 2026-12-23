---
permalink: /
title: "Rauthy"
excerpt: "Backend engineer building the data layer for AI agents."
description: "Rauthy is a backend engineer working on storage, retrieval, and AI agent infrastructure."
redirect_from:
  - /about/
  - /about.html
hide_title: true
body_class: home
---

<section class="home-hero" aria-labelledby="home-title">
  <div class="home-hero__inner">
    <div class="home-hero__copy">
      <p class="home-eyebrow">Rauthy · Backend Engineer</p>
      <h1 id="home-title">Building the data layer for AI agents.</h1>
      <p class="home-lead">I work on storage, indexing, and retrieval, and currently build and extend agent frameworks such as <strong>Hermes</strong> and <strong>cc-connect</strong> — the runtime, tooling, and data components that make agents useful in practice.</p>
      <div class="home-actions">
        <a class="button button--primary" href="mailto:{{ site.author.email }}"><i class="fas fa-envelope" aria-hidden="true"></i>Get in touch</a>
        <a class="button button--secondary" href="{{ '/cv/' | relative_url }}"><i class="fas fa-file-alt" aria-hidden="true"></i>View CV</a>
      </div>
      <div class="home-social" aria-label="External profiles">
        <a href="https://github.com/Rauthy"><i class="fab fa-github" aria-hidden="true"></i>GitHub</a>
        <a href="https://www.zhihu.com/people/rauthy">Zhihu</a>
        <a href="https://x.com/{{ site.author.twitter }}" aria-label="X">{% include x-logo.html %}</a>
      </div>
    </div>
    <figure class="home-portrait">
      <img src="{{ '/images/personal_photo-portrait.jpg' | relative_url }}" alt="Portrait of Rauthy" width="857" height="1200" decoding="async">
    </figure>
  </div>
</section>

<section class="home-section" aria-labelledby="background-title">
  <div class="home-section__inner">
    <div class="section-heading">
      <p class="section-kicker">Background</p>
      <h2 id="background-title">From storage engines to agent infrastructure.</h2>
    </div>

    <div class="focus-grid">
      <article class="focus-item">
        <span class="focus-item__number">01</span>
        <h3>Key-value storage</h3>
        <p>I started in database systems, working on LSM-tree storage engines and secondary indexes. That work spans the trade-offs behind modern engines such as <a href="https://github.com/google/leveldb">LevelDB</a> and <a href="https://github.com/facebook/rocksdb">RocksDB</a>: memory cost, write amplification, range queries, and update-heavy workloads.</p>
      </article>

      <article class="focus-item">
        <span class="focus-item__number">02</span>
        <h3>Agent frameworks</h3>
        <p>My current work lives in agent runtimes: driving the agent loop, registering and invoking tools, and persisting or resuming sessions. Underneath, the open questions are still data questions — what state to keep, how to index it, and how to keep latency and cost predictable as context grows.</p>
      </article>
    </div>

    <div class="home-note">
      <div class="home-note__education">
        <p class="section-kicker">Education</p>
        <p>I studied software engineering at Wuhan University, where my work centered on database systems, LSM-tree storage, secondary indexes, and spatio-temporal data.</p>
      </div>
      <blockquote>Understand the workload, measure it, then design the simplest structure that fits.</blockquote>
    </div>
  </div>
</section>

<section class="home-wechat" aria-labelledby="wechat-title">
  <div class="home-wechat__inner">
    <div class="home-wechat__copy">
      <p class="section-kicker">WeChat · AI industry updates</p>
      <h2 id="wechat-title">{{ site.wechat.name }}</h2>
      <p>I share practical progress across the AI industry here: new models, agent systems, developer tools, and product shifts worth paying attention to.</p>
      <ul class="home-wechat__topics" aria-label="Topics">
        <li>Models &amp; research</li>
        <li>Agents &amp; tools</li>
        <li>Product signals</li>
      </ul>
      <p class="home-wechat__hint"><i class="fas fa-qrcode" aria-hidden="true"></i>Scan with WeChat to follow.</p>
    </div>
    <figure class="home-wechat__qr">
      <img src="{{ site.wechat.qr_image | relative_url }}" alt="{{ site.wechat.name }}微信公众号二维码" width="939" height="1252" loading="lazy" decoding="async">
    </figure>
  </div>
</section>

<section class="home-contact" aria-labelledby="contact-title">
  <div class="home-contact__inner">
    <div>
      <p class="section-kicker">Contact</p>
      <h2 id="contact-title">Let's talk about agent infrastructure and databases.</h2>
    </div>
    <div class="home-contact__links">
      <a class="button button--light" href="mailto:{{ site.author.email }}">{{ site.author.email }}<i class="fas fa-arrow-right" aria-hidden="true"></i></a>
      <p>Open to conversations about agent runtimes, data infrastructure, and anything in between.</p>
    </div>
  </div>
</section>
