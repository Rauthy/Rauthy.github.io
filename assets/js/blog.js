(function () {
  "use strict";

  var indexNode = document.getElementById("blog-post-index");
  if (!indexNode) return;

  var posts = [];
  try {
    posts = JSON.parse(indexNode.textContent || "[]");
  } catch (error) {
    console.error("Unable to parse the blog index.", error);
    return;
  }

  var searchInput = document.getElementById("blog-search");
  var tagFilter = document.getElementById("blog-tag-filter");
  var dateFilter = document.getElementById("blog-date-filter");
  var clearButton = document.getElementById("blog-clear");
  var form = document.getElementById("blog-filters");
  var resultsList = document.getElementById("blog-results");
  var emptyState = document.getElementById("blog-empty");
  var emptyText = document.getElementById("blog-empty-text");
  var countLabel = document.getElementById("blog-count");
  var resultsHead = document.getElementById("blog-results-head");

  if (
    !searchInput ||
    !tagFilter ||
    !dateFilter ||
    !clearButton ||
    !form ||
    !resultsList ||
    !emptyState ||
    !emptyText ||
    !countLabel ||
    !resultsHead
  ) {
    return;
  }

  function normalize(value) {
    var text = String(value || "");
    if (typeof text.normalize === "function") {
      text = text.normalize("NFKC");
    }
    return text.toLocaleLowerCase().trim();
  }

  var preparedPosts = posts.map(function (post) {
    var tags = Array.isArray(post.tags) ? post.tags : [];
    var categories = Array.isArray(post.categories) ? post.categories : [];
    return {
      title: post.title || "Untitled",
      url: post.url || "#",
      date: post.date || "",
      dateLabel: post.dateLabel || post.date || "",
      tags: tags,
      tagsNormalized: tags.map(normalize),
      excerpt: post.excerpt || post.content || "",
      searchText: normalize(
        [post.title, post.excerpt, post.content, categories.join(" "), tags.join(" ")].join(" ")
      ),
    };
  });

  function truncate(text, limit) {
    var value = String(text || "").trim();
    if (value.length <= limit) return value;
    return value.slice(0, limit - 3).trimEnd() + "...";
  }

  var activeTag = "";
  var tagButtons = tagFilter.querySelectorAll("[data-tag-value]");

  function findTagButton(requestedTag) {
    var requested = normalize(requestedTag);
    var match = null;
    Array.prototype.some.call(tagButtons, function (button) {
      if (normalize(button.dataset.tagValue || "") === requested) {
        match = button;
        return true;
      }
      return false;
    });
    return match;
  }

  function setActiveTag(requestedTag) {
    var button = findTagButton(requestedTag) || findTagButton("");
    activeTag = button ? button.dataset.tagValue || "" : "";
    var active = normalize(activeTag);

    Array.prototype.forEach.call(tagButtons, function (item) {
      var isActive = normalize(item.dataset.tagValue || "") === active;
      item.classList.toggle("is-active", isActive);
      item.setAttribute("aria-pressed", isActive ? "true" : "false");
    });
  }

  var activeDate = "";
  var dateButtons = dateFilter.querySelectorAll("[data-date-value]");

  function setActiveDate(requestedDate) {
    var requested = normalize(requestedDate);
    var match = null;
    Array.prototype.some.call(dateButtons, function (button) {
      if (normalize(button.dataset.dateValue || "") === requested) {
        match = button;
        return true;
      }
      return false;
    });

    match = match || Array.prototype.find.call(dateButtons, function (button) {
      return !button.dataset.dateValue;
    });
    activeDate = match ? match.dataset.dateValue || "" : "";
    var active = normalize(activeDate);

    Array.prototype.forEach.call(dateButtons, function (button) {
      var isActive = normalize(button.dataset.dateValue || "") === active;
      button.classList.toggle("is-active", isActive);
      button.setAttribute("aria-pressed", isActive ? "true" : "false");
    });
  }

  function createTagLink(tag) {
    var item = document.createElement("li");
    var link = document.createElement("a");
    link.href = "?tag=" + encodeURIComponent(tag);
    link.dataset.tagLink = tag;
    link.textContent = tag;
    item.appendChild(link);
    return item;
  }

  function renderPosts(filteredPosts) {
    resultsList.replaceChildren();

    filteredPosts.forEach(function (post) {
      var item = document.createElement("li");
      item.className = "blog-entry";

      var time = document.createElement("time");
      time.className = "blog-entry__date";
      time.dateTime = post.date;
      time.textContent = post.dateLabel;

      var body = document.createElement("div");
      body.className = "blog-entry__body";

      var title = document.createElement("h2");
      title.className = "blog-entry__title";

      var titleLink = document.createElement("a");
      titleLink.href = post.url;
      titleLink.textContent = post.title;
      title.appendChild(titleLink);
      body.appendChild(title);

      var excerpt = truncate(post.excerpt, 190);
      if (excerpt) {
        var summary = document.createElement("p");
        summary.className = "blog-entry__excerpt";
        summary.textContent = excerpt;
        body.appendChild(summary);
      }

      if (post.tags.length) {
        var tags = document.createElement("ul");
        tags.className = "blog-entry__tags";
        tags.setAttribute("aria-label", "Post tags");
        post.tags.forEach(function (tag) {
          tags.appendChild(createTagLink(tag));
        });
        body.appendChild(tags);
      }

      item.appendChild(time);
      item.appendChild(body);
      resultsList.appendChild(item);
    });

    var hasPosts = preparedPosts.length > 0;
    var hasResults = filteredPosts.length > 0;

    resultsList.hidden = !hasResults;
    emptyState.hidden = hasResults;
    emptyText.textContent = hasPosts ? "No posts match these filters." : "No posts yet.";
    countLabel.textContent =
      filteredPosts.length + " " + (filteredPosts.length === 1 ? "post" : "posts");
  }

  function syncUrl() {
    var params = new URLSearchParams();
    var query = searchInput.value.trim();
    var tag = activeTag;
    var date = activeDate;

    if (query) params.set("q", query);
    if (tag) params.set("tag", tag);
    if (date) params.set("date", date);

    var search = params.toString();
    var nextUrl = window.location.pathname + (search ? "?" + search : "") + window.location.hash;
    window.history.replaceState(null, "", nextUrl);
  }

  function applyFilters() {
    var query = normalize(searchInput.value);
    var terms = query ? query.split(/\s+/).filter(Boolean) : [];
    var selectedTag = normalize(activeTag);
    var selectedDate = activeDate;

    var filteredPosts = preparedPosts.filter(function (post) {
      var dateMatches = !selectedDate || post.date === selectedDate;
      var tagMatches = !selectedTag || post.tagsNormalized.indexOf(selectedTag) !== -1;
      var keywordMatches =
        !terms.length ||
        terms.every(function (term) {
          return post.searchText.indexOf(term) !== -1;
        });
      return dateMatches && tagMatches && keywordMatches;
    });

    clearButton.disabled = !(query || selectedTag || selectedDate);
    renderPosts(filteredPosts);
    syncUrl();
  }

  var initialParams = new URLSearchParams(window.location.search);
  searchInput.value = initialParams.get("q") || "";

  var initialTag = initialParams.get("tag") || "";
  setActiveTag(initialTag);

  var initialDate = initialParams.get("date") || "";
  setActiveDate(initialDate);

  var filterTimer;
  function scheduleFilter() {
    window.clearTimeout(filterTimer);
    filterTimer = window.setTimeout(applyFilters, 80);
  }

  searchInput.addEventListener("input", scheduleFilter);

  tagFilter.addEventListener("click", function (event) {
    var button = event.target instanceof Element
      ? event.target.closest("[data-tag-value]")
      : null;
    if (!button) return;
    setActiveTag(button.dataset.tagValue || "");
    applyFilters();
  });

  dateFilter.addEventListener("click", function (event) {
    var button = event.target instanceof Element
      ? event.target.closest("[data-date-value]")
      : null;
    if (!button) return;
    setActiveDate(button.dataset.dateValue || "");
    applyFilters();
  });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
  });

  clearButton.addEventListener("click", function () {
    searchInput.value = "";
    setActiveTag("");
    setActiveDate("");
    applyFilters();
    searchInput.focus();
  });

  resultsList.addEventListener("click", function (event) {
    var tagLink = event.target instanceof Element
      ? event.target.closest("[data-tag-link]")
      : null;
    if (!tagLink) return;

    event.preventDefault();
    setActiveTag(tagLink.dataset.tagLink || "");
    applyFilters();
    var behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? "auto"
      : "smooth";
    resultsHead.scrollIntoView({ behavior: behavior, block: "start" });
  });

  applyFilters();
})();
