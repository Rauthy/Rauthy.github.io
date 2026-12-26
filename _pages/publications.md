---
layout: archive
title: "Publications"
permalink: /publications/
body_class: publications-page
published: false
---

<div class="pub-list">
  {% for post in site.publications reversed %}
    <article class="pub-entry">
      <p class="pub-entry__year">{{ post.date | date: "%Y" }}</p>
      <div class="pub-entry__body">
        <p class="pub-entry__venue">{{ post.venue }}</p>
        <h2 class="pub-entry__title"><a href="{{ post.url | relative_url }}">{{ post.title }}</a></h2>
        <p class="pub-entry__citation">{{ post.citation }}</p>
        {% if post.excerpt %}
          <p class="pub-entry__summary">{{ post.excerpt | strip_html }}</p>
        {% endif %}
        <div class="pub-entry__actions">
          {% if post.paperurl %}
            <a class="text-action" href="{% if post.paperurl contains '://' %}{{ post.paperurl }}{% else %}{{ post.paperurl | relative_url }}{% endif %}" target="_blank" rel="noopener">Read paper<i class="fas fa-arrow-right" aria-hidden="true"></i></a>
          {% endif %}
          <a class="text-action text-action--muted" href="{{ post.url | relative_url }}">Details</a>
        </div>
      </div>
    </article>
  {% endfor %}
</div>
