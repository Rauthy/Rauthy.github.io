---
layout: archive
title: "CV"
permalink: /cv/
redirect_from:
  - /resume
body_class: cv-page
---

<div class="cv-intro">
  <p>Backend engineer working across storage systems, retrieval, and AI agent infrastructure.</p>
  <div class="cv-intro__links">
    <a href="mailto:{{ site.author.email }}"><i class="fas fa-envelope" aria-hidden="true"></i>{{ site.author.email }}</a>
    <a href="https://github.com/Rauthy"><i class="fab fa-github" aria-hidden="true"></i>GitHub</a>
    <a href="https://www.zhihu.com/people/rauthy">Zhihu</a>
  </div>
</div>

<section class="cv-section">
  <h2 class="cv-section__title">Experience</h2>
  <div class="cv-section__body">
    <ol class="cv-timeline">
      <li class="cv-item">
        <p class="cv-item__date">2025.10 — 2026.12</p>
        <div>
          <h3>Software Engineer</h3>
          <p class="cv-item__org">ByteDance · Seed-LBPE-aPaaS-Data <span>(formerly Feishu LBPE-aPaaS-Data)</span></p>
          <p class="cv-item__desc">Miaoda product development.</p>
        </div>
      </li>
      <li class="cv-item">
        <p class="cv-item__date">2023.07 — 2025.10</p>
        <div>
          <h3>Software Engineer</h3>
          <p class="cv-item__org">Alibaba Group</p>
          <p class="cv-item__desc">Big data migration tool and product development, focused on lakehouse migration.</p>
        </div>
      </li>
      <li class="cv-item">
        <p class="cv-item__date">2022.07 — 2022.09</p>
        <div>
          <h3>Academic Cooperation Intern</h3>
          <p class="cv-item__org">OceanBase, Ant Group</p>
          <p class="cv-item__desc">Project: Hybrid Storage Engine for Large-scale Bus Data.</p>
        </div>
      </li>
    </ol>
  </div>
</section>

<section class="cv-section">
  <h2 class="cv-section__title">Education</h2>
  <div class="cv-section__body">
    <ol class="cv-timeline">
      <li class="cv-item">
        <p class="cv-item__date">2020.09 — 2023.06</p>
        <div>
          <h3>M.S. in Software Engineering</h3>
          <p class="cv-item__org">Wuhan University</p>
        </div>
      </li>
      <li class="cv-item">
        <p class="cv-item__date">2016.09 — 2020.06</p>
        <div>
          <h3>B.S. in Software Engineering</h3>
          <p class="cv-item__org">Wuhan University</p>
        </div>
      </li>
    </ol>
  </div>
</section>

<section class="cv-section">
  <h2 class="cv-section__title">Skills</h2>
  <div class="cv-section__body">
    <ul class="skill-list">
      <li>Key-value Storage (LevelDB)</li>
      <li>Java</li>
      <li>Go</li>
      <li>Mathematical Analysis</li>
    </ul>
  </div>
</section>

{% if site.publications.size > 0 %}
<section class="cv-section">
  <h2 class="cv-section__title">Publications</h2>
  <div class="cv-section__body">
    {% for post in site.publications reversed %}
      <article class="cv-publication">
        <p class="cv-publication__venue">{{ post.venue }} · {{ post.date | date: "%Y" }}</p>
        <h3><a href="{{ post.url | relative_url }}">{{ post.title }}</a></h3>
        <p class="cv-publication__citation">{{ post.citation }}</p>
        {% if post.paperurl %}
          <a class="text-action" href="{% if post.paperurl contains '://' %}{{ post.paperurl }}{% else %}{{ post.paperurl | relative_url }}{% endif %}" target="_blank" rel="noopener">Read paper<i class="fas fa-arrow-right" aria-hidden="true"></i></a>
        {% endif %}
      </article>
    {% endfor %}
  </div>
</section>
{% endif %}

{% if site.talks.size > 0 %}
<section class="cv-section">
  <h2 class="cv-section__title">Talks</h2>
  <div class="cv-section__body">
    <ul class="cv-compact-list">
      {% for post in site.talks reversed %}
        <li><a href="{{ post.url | relative_url }}">{{ post.title }}</a><span>{{ post.date | date: "%Y" }}</span></li>
      {% endfor %}
    </ul>
  </div>
</section>
{% endif %}

{% if site.teaching.size > 0 %}
<section class="cv-section">
  <h2 class="cv-section__title">Teaching</h2>
  <div class="cv-section__body">
    <ul class="cv-compact-list">
      {% for post in site.teaching reversed %}
        <li><a href="{{ post.url | relative_url }}">{{ post.title }}</a><span>{{ post.date | date: "%Y" }}</span></li>
      {% endfor %}
    </ul>
  </div>
</section>
{% endif %}
