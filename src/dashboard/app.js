// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Dashboard. No build step and no dependencies. Everything shown is inserted as text, never as HTML.
(function () {
  "use strict";
  var root = document.getElementById("root");
  var TOKEN_KEY = "gv_session";
  var token = null;
  var me = null;
  var tab = "connections";
  var pollTimer = null;

  function store(op, v) {
    try {
      if (op === "get") return window.localStorage.getItem(TOKEN_KEY);
      if (op === "set") window.localStorage.setItem(TOKEN_KEY, v);
      if (op === "del") window.localStorage.removeItem(TOKEN_KEY);
    } catch (e) { /* storage blocked: the session just lasts until the tab closes */ }
    return null;
  }

  function h(tag, attrs) {
    var el = document.createElement(tag);
    var a = attrs || {};
    Object.keys(a).forEach(function (k) {
      var v = a[k];
      if (v === null || v === undefined || v === false) return;
      if (k === "class") el.className = v;
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, "");
      else el.setAttribute(k, String(v));
    });
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }
  function append(el, c) {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) c.forEach(function (x) { append(el, x); });
    else el.appendChild(typeof c === "object" ? c : document.createTextNode(String(c)));
  }
  function mount(node) { root.replaceChildren(node); }

  function api(path, opts) {
    var o = opts || {};
    var headers = { "Content-Type": "application/json" };
    if (token && o.auth !== false) headers.Authorization = "Bearer " + token;
    return fetch("/app/api" + path, { method: o.method || (o.body ? "POST" : "GET"), headers: headers, body: o.body ? JSON.stringify(o.body) : undefined })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (r.status === 401 && o.auth !== false) { signedOut(); throw new Error("Please sign in again."); }
          if (!r.ok) { var e = new Error(j.message || j.error || ("HTTP " + r.status)); e.body = j; e.status = r.status; throw e; }
          return j;
        });
      });
  }
  function tool(name, args) { return api("/tools/" + name, { body: args || {} }).then(function (j) { return j.result; }); }

  function signedOut() { token = null; me = null; store("del"); stopPoll(); showAuth(); }
  function stopPoll() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }

  // ── sign in ────────────────────────────────────────────────────────────────
  function showAuth(message) {
    var mode = "login";
    var msg = h("div");
    var email = h("input", { type: "email", id: "email", autocomplete: "username", required: true });
    var pw = h("input", { type: "password", id: "pw", autocomplete: "current-password", required: true, minlength: 10 });
    var submit = h("button", { class: "primary", type: "submit" }, "Sign in");
    var toggle = h("button", { type: "button" }, "Create an account");
    var form = h("form", { class: "card", novalidate: true },
      h("h1", {}, "Groundvolume"),
      h("p", { class: "muted" }, "Search and AI-demand data, from sources you connect."),
      msg,
      h("label", { for: "email" }, "Email"), email,
      h("label", { for: "pw" }, "Password"), pw,
      h("p", { class: "muted", id: "hint" }, ""),
      h("div", { class: "row between" }, submit, toggle));
    function setMode(m) {
      mode = m;
      submit.textContent = m === "login" ? "Sign in" : "Create account";
      toggle.textContent = m === "login" ? "Create an account" : "I already have an account";
      pw.autocomplete = m === "login" ? "current-password" : "new-password";
      form.querySelector("#hint").textContent = m === "login" ? "" : "At least 10 characters. The first account on a server is always allowed; later ones need the operator to allow sign-up.";
    }
    toggle.addEventListener("click", function () { setMode(mode === "login" ? "register" : "login"); });
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      submit.disabled = true;
      msg.replaceChildren();
      api("/auth/" + (mode === "login" ? "login" : "register"), { auth: false, body: { email: email.value, password: pw.value } })
        .then(function (j) { token = j.token; store("set", token); return boot(); })
        .catch(function (e) {
          var text = e.body && e.body.error === "invalid_credentials" ? "Wrong email or password." :
            e.body && e.body.error === "signup_closed" ? "Sign-up is closed on this server. Ask the operator, or sign in." :
            e.body && e.body.error === "email_taken" ? "An account with this email already exists." : e.message;
          msg.replaceChildren(h("div", { class: "notice bad", role: "alert" }, text));
        })
        .then(function () { submit.disabled = false; });
    });
    var box = h("div", { class: "auth" }, message ? h("div", { class: "notice" }, message) : null, form);
    mount(box);
    email.focus();
  }

  // ── shell ──────────────────────────────────────────────────────────────────
  var TABS = [["connections", "Connections"], ["projects", "Projects"], ["search", "Search data"], ["pages", "Pages"], ["discovery", "Discovery"], ["keywords", "Keywords"], ["ai", "AI connect"], ["activity", "Activity"]];
  function shell(content) {
    var nav = h("nav", { "aria-label": "Sections" }, TABS.map(function (t) {
      return h("button", { "aria-current": tab === t[0] ? "page" : null, onclick: function () { tab = t[0]; render(); } }, t[1]);
    }));
    return h("div", {},
      h("header", { class: "top" }, h("span", { class: "brand" }, "Groundvolume"), nav, h("span", { class: "spacer" }),
        h("span", { class: "muted" }, me ? me.email : ""),
        h("button", { onclick: function () { api("/auth/logout", { method: "POST", body: {} }).catch(function () {}).then(signedOut); } }, "Sign out")),
      h("main", { class: "wrap" }, content));
  }
  function render() {
    stopPoll();
    var views = { connections: viewConnections, projects: viewProjects, search: viewSearch, pages: viewPages, discovery: viewDiscovery, keywords: viewKeywords, ai: viewAi, activity: viewActivity };
    var holder = h("div", {}, h("p", { class: "muted" }, "Loading…"));
    mount(shell(holder));
    Promise.resolve(views[tab](holder)).catch(function (e) {
      holder.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message));
    });
  }
  function boot() {
    return api("/me").then(function (j) { me = j.user; render(); }).catch(function () { /* signedOut already shown */ });
  }

  function when(iso) { return iso ? new Date(iso).toLocaleString() : "never"; }
  function badge(text, cls) { return h("span", { class: "badge " + (cls || String(text).toLowerCase()) }, text); }

  // ── connections ────────────────────────────────────────────────────────────
  function viewConnections(holder) {
    var listBox = h("div");
    var kinds = {};
    var formBox = h("div");
    // The list refreshes by itself while a connection is pending; the form below is built once so it keeps what the user typed.
    function refresh() {
      return api("/connections").then(function (r) {
        var conns = r.connections;
        listBox.replaceChildren(conns.length === 0
          ? h("div", { class: "empty card" }, "Nothing connected yet. Connect a WordPress site below to start collecting its content and SEO fields.")
          : h("div", {}, conns.map(function (c) { return connectionCard(c, kinds, refresh); })));
        stopPoll();
        if (conns.some(function (c) { return c.status === "pending"; })) pollTimer = setInterval(function () { refresh().catch(function () {}); }, 5000);
      });
    }
    return api("/connectors").then(function (r) {
      r.connectors.forEach(function (k) { kinds[k.kind] = k; });
      formBox.replaceChildren(wordpressForm(kinds.wordpress, refresh));
      holder.replaceChildren(h("div", {}, justConnected ? h("div", { class: "notice good", role: "status" }, "Approved. Groundvolume is reading the site now; the status below updates by itself.") : null), h("h1", {}, "Connections"), h("p", { class: "muted" }, "Everything Groundvolume reads, and what it is allowed to read. Disconnecting deletes what was collected."), listBox, formBox);
      return refresh();
    });
  }
  function connectionCard(c, kinds, refresh) {
    var k = kinds[c.kind] || { title: c.kind };
    var result = h("p", { class: "muted" }, c.lastMessage || "");
    var sync = h("button", { onclick: function () {
      sync.disabled = true; sync.textContent = "Syncing…";
      api("/connections/" + c.id + "/sync", { method: "POST", body: {} }).then(function (j) { result.textContent = j.message; }).catch(function (e) { result.textContent = e.message; })
        .then(function () { refresh().catch(function () {}); });
    } }, "Sync now");
    var del = h("button", { class: "danger", onclick: function () {
      if (!window.confirm("Disconnect " + c.label + "? This deletes the stored credential and everything collected from it.")) return;
      api("/connections/" + c.id, { method: "DELETE" }).then(function () { render(); }).catch(function (e) { window.alert(e.message); });
    } }, "Disconnect");
    return h("div", { class: "card" },
      h("div", { class: "row between" },
        h("div", {}, h("strong", {}, c.label), " ", badge(c.status), h("div", { class: "muted" }, k.title + (c.siteUrl ? " · " + c.siteUrl : ""))),
        h("div", { class: "row" }, c.kind === "wordpress" ? sync : null, del)),
      result,
      h("p", { class: "muted" }, "Last sync: " + when(c.lastSyncAt) + " · Allowed to read: " + c.scopes.join(", ")));
  }
  function wordpressForm(kind, refresh) {
    var site = h("input", { type: "text", id: "wp-site", placeholder: "blog.example.com", autocomplete: "off", required: true });
    var agree = h("input", { type: "checkbox", id: "wp-consent" });
    var out = h("div");
    var go = h("button", { class: "primary", type: "submit" }, "Connect site");
    var form = h("form", { class: "card", novalidate: true },
      h("h2", {}, "Connect a WordPress site"),
      h("p", { class: "muted" }, "Install the Groundvolume Connect plugin on the site first (it is read-only). You then approve access on your own site, so no password is copied."),
      h("label", { for: "wp-site" }, "Site address"), site,
      h("label", { class: "check", for: "wp-consent" }, agree, h("span", {}, kind ? kind.consent : "")),
      go, out);
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      out.replaceChildren();
      if (!agree.checked) { out.replaceChildren(h("div", { class: "notice bad", role: "alert" }, "Tick the box to agree to what Groundvolume will read.")); return; }
      go.disabled = true;
      api("/connections/wordpress/start", { body: { site_url: site.value.trim(), consent: true } })
        .then(function (j) {
          out.replaceChildren(h("div", { class: "notice good" }, "Almost done. Open the approval page on your site and click “Yes, approve this connection”."),
            h("p", {}, h("a", { class: "btn primary", href: j.authorize_url, target: "_blank", rel: "noopener" }, "Open approval page on " + new URL(j.authorize_url).host)),
            h("p", { class: "muted" }, "This page updates by itself once you approve."));
          refresh().catch(function () {});
        })
        .catch(function (e) {
          var t = e.body && e.body.error === "public_url_not_configured" ? "This server has no PUBLIC_URL set, so WordPress cannot send you back. The operator needs to set it." :
            e.body && e.body.error === "already_connected" ? "This site is already connected. Use Sync now on its card, or Disconnect it first if you want to connect it again." : e.message;
          out.replaceChildren(h("div", { class: "notice bad", role: "alert" }, t));
        })
        .then(function () { go.disabled = false; });
    });
    return form;
  }

  // ── pages ──────────────────────────────────────────────────────────────────
  function viewPages(holder) {
    var search = h("input", { type: "text", placeholder: "Search title, URL or keyword", "aria-label": "Search pages" });
    var missing = h("input", { type: "checkbox", id: "missing" });
    var results = h("div");
    function load() {
      return tool("site_content", { search: search.value.trim() || undefined, missing_focus_keyword: missing.checked, limit: 200 }).then(function (r) {
        if (r.pages.length === 0) { results.replaceChildren(h("div", { class: "empty" }, "No pages yet. Connect a WordPress site and wait for the first sync.")); return; }
        var rows = r.pages.map(function (p) {
          return h("tr", {}, h("td", {}, h("a", { href: p.url, target: "_blank", rel: "noopener" }, p.title || p.url), h("div", { class: "muted" }, p.type)),
            h("td", {}, p.focus_keyword || h("span", { class: "muted" }, "none")),
            h("td", {}, p.seo_plugin || ""),
            h("td", { class: "num" }, p.seo_score === null || p.seo_score === undefined ? "" : p.seo_score),
            h("td", { class: "num" }, p.word_count));
        });
        results.replaceChildren(h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Page"), h("th", {}, "Focus keyword"), h("th", {}, "SEO plugin"), h("th", { class: "num" }, "Score"), h("th", { class: "num" }, "Words"))), h("tbody", {}, rows))),
          h("p", { class: "muted" }, r.pages.length + " shown"));
      });
    }
    var t;
    search.addEventListener("input", function () { clearTimeout(t); t = setTimeout(function () { load().catch(showErr); }, 250); });
    missing.addEventListener("change", function () { load().catch(showErr); });
    function showErr(e) { results.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); }
    holder.replaceChildren(h("h1", {}, "Pages"), h("p", { class: "muted" }, "Content and SEO fields read from your connected sites."),
      h("div", { class: "card" }, h("div", { class: "row" }, search, h("label", { class: "check", for: "missing" }, missing, h("span", {}, "Only pages with no focus keyword"))), results));
    return load();
  }

  // ── keywords ───────────────────────────────────────────────────────────────
  function viewKeywords(holder) {
    var box = h("textarea", { placeholder: "one keyword per line", "aria-label": "Keywords" });
    var out = h("div");
    var go = h("button", { class: "primary" }, "Look up");
    go.addEventListener("click", function () {
      var kws = box.value.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
      if (kws.length === 0) return;
      go.disabled = true;
      tool("keyword_metrics", { keywords: kws.slice(0, 200), mode: "free_only" }).then(function (r) {
        var rows = r.results.map(function (x) {
          var demand = (x.siteSignals || []).reduce(function (a, s) { return a + (s.impressions || 0); }, 0);
          return h("tr", {}, h("td", {}, x.keyword), h("td", { class: "num" }, x.searchVolume === null ? "–" : x.searchVolume.toLocaleString()),
            h("td", { class: "num" }, x.cpc === null ? "–" : x.cpc), h("td", {}, x.label ? badge(x.label) : null),
            h("td", { class: "num" }, demand ? demand.toLocaleString() : "–"), h("td", { class: "muted" }, x.status));
        });
        out.replaceChildren(h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Keyword"), h("th", { class: "num" }, "Volume"), h("th", { class: "num" }, "CPC"), h("th", {}, "Label"), h("th", { class: "num" }, "Your site impressions"), h("th", {}, "Status"))), h("tbody", {}, rows))),
          h("p", { class: "muted" }, "Free lookups only: cache, imported volumes and your own sites. Nothing is bought. “Your site impressions” is demand evidence for your site, not search volume."));
      }).catch(function (e) { out.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); })
        .then(function () { go.disabled = false; });
    });
    // measuring a list costs money, so it is two steps: a preview that spends nothing, then an explicit click
    var mBox = h("textarea", { rows: "5", placeholder: "Paste up to 1,000 keywords, one per line", "aria-label": "Keywords to measure" });
    var mOut = h("div");
    var mCheck = h("button", {}, "Check what measuring would cost");
    mCheck.addEventListener("click", function () {
      var kws = mBox.value.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
      if (kws.length === 0) { mOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, "Paste at least one keyword.")); return; }
      mCheck.disabled = true;
      api("/keywords/measure", { method: "POST", body: { keywords: kws.slice(0, 1000) } }).then(function (r) {
        var p = r.preview;
        var note = p.valid + " usable, " + p.invalid + " skipped (too long or odd characters), " + p.cached + " already measured. ";
        if (p.toLookUp === 0) { mOut.replaceChildren(h("div", { class: "notice" }, note + "Nothing left to measure.")); return; }
        if (p.paidLookups !== "enabled") { mOut.replaceChildren(h("div", { class: "notice" }, note + "Paid lookups are off on this server.")); return; }
        var confirm = h("button", { class: "primary" }, "Measure " + p.toLookUp + " keywords for about $" + p.estimatedCostUsd.toFixed(2));
        confirm.addEventListener("click", function () {
          confirm.disabled = true;
          api("/keywords/measure", { method: "POST", body: { keywords: kws.slice(0, 1000), confirm: true } }).then(function (d) {
            mOut.replaceChildren(h("div", { class: "notice good" }, d.result.measured + " measured, " + d.result.noData + " with no data from Google, $" + d.result.costUsd.toFixed(2) + " spent. Other tools read these through the data API."));
          }).catch(function (e) { mOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); });
        });
        mOut.replaceChildren(h("div", { class: "notice" }, note), confirm, " ", h("span", { class: "muted" }, "Costs money, within your daily limit."));
      }).catch(function (e) { mOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); })
        .then(function () { mCheck.disabled = false; });
    });
    holder.replaceChildren(h("h1", {}, "Keywords"), h("p", { class: "muted" }, "Every number carries a label: measured, modelled or estimated."), h("div", { class: "card" }, box, h("div", { class: "row" }, go)), out,
      h("div", { class: "card" }, h("h2", {}, "Measure a list"), h("p", { class: "muted" }, "Gets the monthly search volume (Google Ads data) for keywords that have none yet: about $0.09 for up to 1,000. It shows the cost first and spends only after you confirm, within your daily limit. Measured volumes are then available to your other tools through the data API."), mBox, h("div", { class: "row" }, mCheck), mOut));
  }

  // ── discovery ──────────────────────────────────────────────────────────────
  function viewDiscovery(holder) {
    var seedsOut = h("div");
    var startOut = h("div");
    var box = h("textarea", { rows: "4", placeholder: "One topic per line, for example:\ncompetitor price tracking\nremote jobs no experience", "aria-label": "Topics to explore" });
    var go = h("button", { class: "primary" }, "Find real phrases");
    go.addEventListener("click", function () {
      var phrases = box.value.split(/\r?\n/).map(function (x) { return x.trim(); }).filter(function (x) { return x.length >= 3; });
      if (phrases.length === 0) { startOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, "Enter at least one topic.")); return; }
      go.disabled = true;
      api("/discovery/start", { method: "POST", body: { phrases: phrases } }).then(function (r) {
        startOut.replaceChildren(h("div", { class: "notice good" }, r.queued + " topic(s) queued, about " + r.estimatedRequests + " free lookups" + (r.deferred.length ? ". Deferred (daily limit): " + r.deferred.join(", ") : "") + ". It takes a few minutes. Press Refresh below."));
        box.value = "";
        loadSeeds();
      }).catch(function (e) { startOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); }).then(function () { go.disabled = false; });
    });
    function measureFlow(seed, cell) {
      cell.replaceChildren(h("span", { class: "muted" }, "Checking the cost…"));
      api("/seeds/measure", { method: "POST", body: { seed_ids: [seed.id] } }).then(function (r) {
        var p = r.preview;
        if (p.phrases === 0) { cell.replaceChildren(h("span", { class: "muted" }, "Nothing left to measure")); return; }
        if (p.paidLookups !== "enabled") { cell.replaceChildren(h("span", { class: "muted" }, "Paid lookups are off on this server")); return; }
        var confirm = h("button", { class: "primary" }, "Measure " + p.phrases + " phrases for about $" + p.estimatedCostUsd.toFixed(2));
        confirm.addEventListener("click", function () {
          confirm.disabled = true;
          api("/seeds/measure", { method: "POST", body: { seed_ids: [seed.id], confirm: true } }).then(function (d) {
            cell.replaceChildren(h("span", { class: "muted" }, d.result.measured + " measured, " + d.result.noData + " with no data, $" + d.result.costUsd.toFixed(2) + " spent"));
            loadSeeds();
          }).catch(function (e) { cell.replaceChildren(h("span", { class: "notice bad", role: "alert" }, e.message)); });
        });
        cell.replaceChildren(confirm, " ", h("span", { class: "muted" }, "Costs money, within your daily limit."));
      }).catch(function (e) { cell.replaceChildren(h("span", { class: "notice bad", role: "alert" }, e.message)); });
    }
    function loadSeeds() {
      return api("/seeds").then(function (r) {
        if (r.seeds.length === 0) { seedsOut.replaceChildren(h("p", { class: "muted" }, "No topics yet.")); return; }
        seedsOut.replaceChildren(h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Topic"), h("th", { class: "num" }, "Phrases found"), h("th", { class: "num" }, "With a measured volume"), h("th", {}, "Measure the rest"))),
          h("tbody", {}, r.seeds.map(function (s) {
            var cell = h("td", {});
            var btn = h("button", {}, "Measure…");
            btn.addEventListener("click", function () { measureFlow(s, cell); });
            cell.appendChild(btn);
            return h("tr", {}, h("td", {}, s.phrase + " (" + s.country.toUpperCase() + ")"), h("td", { class: "num" }, String(s.discovered)), h("td", { class: "num" }, String(s.measured)), cell);
          })))));
      }).catch(function (e) { seedsOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); });
    }
    var refresh = h("button", {}, "Refresh");
    refresh.addEventListener("click", loadSeeds);
    loadSeeds();
    holder.replaceChildren(h("h1", {}, "Discovery"),
      h("p", { class: "muted" }, "Finds what people really type near a topic (free), then measures how many times a month they search it (a few cents for up to a thousand phrases, only when you confirm). Phrases are estimated; volumes are measured Google Ads data, low values rounded."),
      h("div", { class: "card" }, h("h2", {}, "Explore topics"), box, h("div", { class: "row" }, go), startOut),
      h("div", { class: "card" }, h("div", { class: "row between" }, h("h2", {}, "Your topics"), refresh), seedsOut,
        h("p", { class: "muted" }, "Other tools read the measured phrases with a data key (scope keywords:read): GET /v1/seeds, then GET /v1/seeds/{id}/phrases. See /docs.")));
  }

  // ── AI connect ─────────────────────────────────────────────────────────────
  function viewAi(holder) {
    var origin = window.location.origin;
    var keyOut = h("div");
    var make = h("button", { class: "primary", onclick: function () {
      if (!window.confirm("Create a new API key? The previous key stops working immediately.")) return;
      api("/api-key", { method: "POST", body: {} }).then(function (j) {
        keyOut.replaceChildren(h("div", { class: "notice good" }, "Copy this key now. It cannot be shown again."), h("pre", {}, j.api_key));
      }).catch(function (e) { keyOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); });
    } }, "Create API key");
    var tokenOut = h("div");
    var tokenList = h("div");
    function loadTokens() {
      return api("/editor-tokens").then(function (r) {
        tokenList.replaceChildren.apply(tokenList, r.tokens.length === 0 ? [h("p", { class: "muted" }, "No editor tokens yet.")] : r.tokens.map(function (t) {
          return h("div", { class: "row between" }, h("span", {}, t.label + " · created " + new Date(t.createdAt).toLocaleDateString() + (t.lastUsedAt ? " · last used " + new Date(t.lastUsedAt).toLocaleDateString() : " · never used")),
            h("button", { class: "danger", onclick: function () {
              if (!window.confirm("Revoke this token? The panel on that site stops working.")) return;
              api("/editor-tokens/" + t.id, { method: "DELETE" }).then(loadTokens).catch(function (e) { window.alert(e.message); });
            } }, "Revoke"));
        }));
      }).catch(function () { /* optional */ });
    }
    var scope = h("select", { "aria-label": "Which site this token may read" }, h("option", { value: "" }, "All my connected sites"));
    var scopeNames = {};
    api("/search").then(function (r) {
      r.properties.forEach(function (p) { scopeNames[p.id] = p.siteUrl; scope.appendChild(h("option", { value: String(p.id) }, p.siteUrl)); });
      if (r.properties.length > 0) scope.value = String(r.properties[0].id);
    }).catch(function () { /* the token can still be created for all sites */ });
    var makeToken = h("button", {}, "Create editor token");
    makeToken.addEventListener("click", function () {
      api("/editor-tokens", { method: "POST", body: { label: "WordPress editor panel" + (scope.value ? " (" + scopeNames[scope.value] + ")" : ""), property_id: scope.value ? Number(scope.value) : null } }).then(function (j) {
        tokenOut.replaceChildren(h("div", { class: "notice good" }, "Copy this token now. It cannot be shown again."), h("pre", {}, j.token));
        loadTokens();
      }).catch(function (e) { tokenOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); });
    });
    loadTokens();
    // read-only keys for other tools (the data API)
    var dkLabel = h("input", { type: "text", maxlength: "80", placeholder: "Name, for example CMS plugin", "aria-label": "Key name" });
    var dkScopes = {};
    var dkScopeBoxes = ["sites:read", "search:read", "keywords:read", "ai:read", "reports:read"].map(function (sc) {
      var cb = h("input", { type: "checkbox", checked: "checked" });
      dkScopes[sc] = cb;
      return h("label", { class: "row" }, cb, h("span", {}, sc));
    });
    var dkLimit = h("select", { "aria-label": "Limit this key to" }, h("option", { value: "" }, "All my sites and projects"));
    api("/search").then(function (r) {
      r.properties.forEach(function (p) { dkLimit.appendChild(h("option", { value: "p:" + p.id }, "Site: " + p.siteUrl)); });
    }).catch(function () { /* optional */ });
    api("/projects").then(function (r) {
      r.projects.forEach(function (x) { dkLimit.appendChild(h("option", { value: "c:" + x.connection.id }, "Project: " + x.connection.label)); });
    }).catch(function () { /* optional */ });
    var dkExpiry = h("select", { "aria-label": "Expires" }, [["", "Never expires"], ["30", "30 days"], ["90", "90 days"], ["365", "1 year"]].map(function (o) { return h("option", { value: o[0] }, o[1]); }));
    var dkOut = h("div");
    var dkList = h("div");
    function loadDataKeys() {
      return api("/data-keys").then(function (r) {
        dkList.replaceChildren.apply(dkList, r.keys.length === 0 ? [h("p", { class: "muted" }, "No data keys yet.")] : r.keys.map(function (k) {
          return h("div", { class: "row between" }, h("span", {}, k.label + " · " + k.scopes.join(", ") + (k.propertyId ? " · one site" : k.connectionId ? " · one project" : " · everything") + (k.expiresAt ? " · expires " + new Date(k.expiresAt).toLocaleDateString() : "") + (k.lastUsedAt ? " · last used " + new Date(k.lastUsedAt).toLocaleDateString() : " · never used")),
            h("button", { class: "danger", onclick: function () {
              if (!window.confirm("Revoke this key? Anything using it stops working.")) return;
              api("/data-keys/" + k.id, { method: "DELETE" }).then(loadDataKeys).catch(function (e) { window.alert(e.message); });
            } }, "Revoke"));
        }));
      }).catch(function () { /* optional */ });
    }
    var dkMake = h("button", {}, "Create data key");
    dkMake.addEventListener("click", function () {
      var chosen = Object.keys(dkScopes).filter(function (k) { return dkScopes[k].checked; });
      if (!dkLabel.value.trim()) { dkOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, "Give the key a name first.")); return; }
      if (chosen.length === 0) { dkOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, "Choose at least one thing it may read.")); return; }
      var lim = dkLimit.value;
      api("/data-keys", { method: "POST", body: { label: dkLabel.value.trim(), scopes: chosen, property_id: lim.indexOf("p:") === 0 ? Number(lim.slice(2)) : null, connection_id: lim.indexOf("c:") === 0 ? Number(lim.slice(2)) : null, expires_in_days: dkExpiry.value ? Number(dkExpiry.value) : null } }).then(function (j) {
        dkOut.replaceChildren(h("div", { class: "notice good" }, "Copy this key now. It cannot be shown again. It is read-only."), h("pre", {}, j.key));
        dkLabel.value = "";
        loadDataKeys();
      }).catch(function (e) { dkOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); });
    });
    loadDataKeys();

    // webhooks: a signed notification to a URL you choose when a site syncs
    var whUrl = h("input", { type: "url", placeholder: "https://your-tool.example.com/groundvolume", "aria-label": "Webhook URL" });
    var whLabel = h("input", { type: "text", maxlength: "80", placeholder: "Name, for example n8n", "aria-label": "Webhook name" });
    var whOut = h("div");
    var whList = h("div");
    function loadWebhooks() {
      return api("/webhooks").then(function (r) {
        whList.replaceChildren.apply(whList, r.webhooks.length === 0 ? [h("p", { class: "muted" }, "No webhooks yet.")] : r.webhooks.map(function (w) {
          var result = h("span", { class: "muted" });
          return h("div", { class: "row between" }, h("span", {}, w.label + " · " + w.url + " · " + (w.active ? "on" : "switched off after repeated failures") + (w.lastStatus ? " · last: " + w.lastStatus : "")),
            h("span", { class: "row" }, result,
              h("button", { onclick: function () {
                api("/webhooks/" + w.id + "/test", { method: "POST", body: {} }).then(function (t) { result.textContent = t.delivered ? "Test delivered (HTTP " + t.status + ")" : "Test failed: " + (t.error || "no answer"); }).catch(function (e) { result.textContent = e.message; });
              } }, "Send test"),
              h("button", { class: "danger", onclick: function () {
                if (!window.confirm("Delete this webhook?")) return;
                api("/webhooks/" + w.id, { method: "DELETE" }).then(loadWebhooks).catch(function (e) { window.alert(e.message); });
              } }, "Delete")));
        }));
      }).catch(function () { /* optional */ });
    }
    var whMake = h("button", {}, "Create webhook");
    whMake.addEventListener("click", function () {
      if (!whUrl.value.trim()) { whOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, "Enter the address to notify.")); return; }
      api("/webhooks", { method: "POST", body: { url: whUrl.value.trim(), label: whLabel.value.trim() || "Webhook", events: ["site.synced"] } }).then(function (j) {
        whOut.replaceChildren(h("div", { class: "notice good" }, "Copy this signing secret now. It cannot be shown again. Use it to check the X-Groundvolume-Signature header."), h("pre", {}, j.secret));
        whUrl.value = ""; whLabel.value = "";
        loadWebhooks();
      }).catch(function (e) { whOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); });
    });
    loadWebhooks();
    function snippet(title, body) { return h("div", { class: "card" }, h("h2", {}, title), h("pre", {}, body)); }
    holder.replaceChildren(h("h1", {}, "AI connect"),
      h("p", { class: "muted" }, "Connect any assistant to your Groundvolume data. They can read your sites, pages and keyword data; keyword lookups never spend money."),
      h("div", { class: "card" }, h("h2", {}, "1. Create an API key"), h("p", { class: "muted" }, "One key per account. Creating a new one replaces the old one."), make, keyOut),
      h("div", { class: "card" }, h("h2", {}, "WordPress editor panel"), h("p", { class: "muted" }, "Shows volume and your own ranking beside a post's focus keyword, inside the post editor. Install the Groundvolume Connect plugin (0.2 or newer), create a token here and paste it under Tools > Groundvolume Connect. The token can only look up one keyword at a time, can never spend money, and can be revoked here. Only the focus keyword leaves your site. Choose the one site this token may read, so a token on one site never sees another site's search data."), h("div", { class: "row" }, scope, makeToken), tokenOut, tokenList),
      h("div", { class: "card" }, h("h2", {}, "Data API keys for other tools"),
        h("p", { class: "muted" }, "Read-only keys for any SEO tool, app or script. Each key can read only what you tick, optionally one site or project, and can expire or be revoked on its own. Nothing a key can do changes your sites or spends money."),
        dkLabel, h("div", {}, dkScopeBoxes), h("div", { class: "row" }, dkLimit, dkExpiry, dkMake), dkOut, dkList,
        h("pre", {}, "Base URL:  " + origin + "/v1\nHeader:    Authorization: Bearer <your key>\nExamples:  GET /v1/sites\n           GET /v1/sites/{id}/queries?min_impressions=50\n           GET /v1/sites/{id}/report?format=md\n           GET /v1/sites/{id}/suggestions")),
      h("div", { class: "card" }, h("h2", {}, "Webhooks"),
        h("p", { class: "muted" }, "Get a signed notification at an address you choose each time one of your sites finishes syncing, so a tool does not have to keep asking. The notice only says what happened; the tool then reads the data through a data key. Failed deliveries are retried a few times."),
        whLabel, whUrl, h("div", { class: "row" }, whMake), whOut, whList),
      snippet("Claude, Antigravity, Cursor and other MCP clients", "Server URL:  " + origin + "/mcp\nHeader:      Authorization: Bearer <your key>"),
      snippet("OpenAI custom actions and anything that reads OpenAPI", "Schema URL:  " + origin + "/openapi.json\nAuth:        Bearer <your key>"),
      snippet("Qwen, DeepSeek, Kimi, GLM, Doubao and other OpenAI-compatible APIs", "Tools:   GET " + origin + "/tools.json            (add ?lang=zh for Chinese)\nRun:     POST " + origin + "/v1/tools/{name}   with Authorization: Bearer <your key>"));
  }

  // ── projects ───────────────────────────────────────────────────────────────
  function lines(text) { return text.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean); }

  function viewProjects(holder) {
    return api("/projects").then(function (r) {
      var cards = r.projects.length === 0
        ? h("div", { class: "empty card" }, "Connect a WordPress site first. Groundvolume learns what a project is about from the site itself.")
        : r.projects.map(function (p) { return projectCard(p, function () { render(); }); });
      holder.replaceChildren(h("h1", {}, "Projects"),
        h("p", { class: "muted" }, "Groundvolume reads what each connected site says about itself and drafts a profile. You check it, fix it and confirm it. Searches and rankings then follow the confirmed profile, so they reflect what you sell, not just what you happened to write."),
        cards);
    });
  }

  function projectCard(p, rerender) {
    var conn = p.connection, prof = p.profile;
    if (!prof) {
      var msg = h("div");
      var go = h("button", { class: "primary" }, "Learn this project");
      go.addEventListener("click", function () {
        go.disabled = true; go.textContent = "Reading the site…";
        api("/connections/" + conn.id + "/profile/generate", { method: "POST", body: {} }).then(rerender)
          .catch(function (e) { msg.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); go.disabled = false; go.textContent = "Learn this project"; });
      });
      return h("div", { class: "card" }, h("div", { class: "row between" }, h("div", {}, h("strong", {}, conn.label), h("div", { class: "muted" }, conn.siteUrl || "")), go),
        h("p", { class: "muted" }, "Not learned yet. This reads the pages already synced and the public home page. Nothing is changed on the site."), msg);
    }

    var id = "p" + conn.id + "-";
    var name = h("input", { type: "text", id: id + "name", value: prof.name });
    var summary = h("textarea", { id: id + "summary", "aria-label": "Summary" }); summary.value = prof.summary;
    var audience = h("input", { type: "text", id: id + "aud", value: prof.audience.join(", ") });
    var topics = h("textarea", { id: id + "topics", "aria-label": "Topics" }); topics.value = prof.topics.map(function (t) { return t.topic; }).join("\n");
    var comps = h("textarea", { id: id + "comps", "aria-label": "Competitors" }); comps.value = prof.competitors.map(function (c) { return c.name; }).join("\n");
    var status = h("div");
    var save = h("button", { class: "primary" }, prof.status === "confirmed" ? "Save changes" : "Save and confirm");
    save.addEventListener("click", function () {
      save.disabled = true;
      var weight = {}; prof.topics.forEach(function (t) { weight[t.topic.toLowerCase()] = t.weight; });
      api("/connections/" + conn.id + "/profile", { method: "PUT", body: {
        name: name.value.trim() || prof.name, summary: summary.value.trim(),
        audience: audience.value.split(",").map(function (s) { return s.trim(); }).filter(Boolean),
        topics: lines(topics.value).map(function (t) { return { topic: t, weight: weight[t.toLowerCase()] || 1 }; }),
        competitors: lines(comps.value).map(function (c) { return { name: c }; }),
      } }).then(rerender).catch(function (e) { status.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); save.disabled = false; });
    });
    var redo = h("button", { onclick: function () {
      var force = prof.status === "confirmed";
      if (force && !window.confirm("Re-read the site and replace your confirmed profile with a fresh draft?")) return;
      api("/connections/" + conn.id + "/profile/generate", { method: "POST", body: { force: force } }).then(rerender).catch(function (e) { status.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); });
    } }, "Re-read the site");

    var below = h("div");
    var card = h("div", { class: "card" },
      h("div", { class: "row between" }, h("div", {}, h("strong", {}, prof.name), " ", badge(prof.status === "confirmed" ? "confirmed" : "draft", prof.status === "confirmed" ? "active" : "pending"),
        h("div", { class: "muted" }, (conn.siteUrl || "") + " · read " + prof.pagesRead + " pages")), redo),
      prof.status === "draft" ? h("div", { class: "notice" }, "This is a draft, a best guess from the site's own words. Correct it, then confirm. Nothing is searched for on a guessed competitor.") : null,
      h("label", { for: id + "name" }, "Project name"), name,
      h("label", { for: id + "summary" }, "What it is"), summary,
      h("label", { for: id + "aud" }, "Who it is for (comma separated)"), audience,
      h("label", { for: id + "topics" }, "Topics it should own (one per line)"), topics,
      h("label", { for: id + "comps" }, "Competitors (one per line)"),
      h("p", { class: "muted" }, "Remove any that are not real competitors and add the ones that are missing. Only the names here are used."), comps,
      h("div", { class: "row" }, save), status, below);
    if (prof.status === "confirmed") { below.appendChild(discoveryBox(conn.id)); below.appendChild(opportunitiesBox(conn.id)); below.appendChild(aiBox(conn.id)); }
    return card;
  }

  function discoveryBox(connectionId) {
    var out = h("div");
    var box = h("textarea", { "aria-label": "Search seeds", class: "tall" });
    var run = h("button", { class: "primary" }, "Run discovery");
    var plan = h("button", {}, "Plan the searches");
    plan.addEventListener("click", function () {
      plan.disabled = true;
      api("/connections/" + connectionId + "/profile/seed-plan").then(function (r) {
        box.value = r.seeds.map(function (s) { return s.phrase; }).join("\n");
        out.replaceChildren(h("p", { class: "muted" }, r.seeds.length + " searches planned from the confirmed profile. Edit the list if you like, then run it."));
        run.hidden = false;
      }).catch(function (e) { out.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); }).then(function () { plan.disabled = false; });
    });
    run.hidden = true;
    run.addEventListener("click", function () {
      run.disabled = true;
      api("/discovery/start", { method: "POST", body: { phrases: lines(box.value).slice(0, 80) } }).then(function (r) {
        out.replaceChildren(h("div", { class: "notice good" }, r.queued + " of " + r.registered + " searches started (about " + r.estimatedRequests + " requests, roughly " + Math.ceil(r.estimatedRequests / 35) + " minutes)."),
          r.deferred.length ? h("p", { class: "muted" }, r.deferred.length + " more are saved and wait for tomorrow's allowance: a daily limit keeps the requests gentle.") : null);
      }).catch(function (e) { out.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); }).then(function () { run.disabled = false; });
    });
    return h("div", { class: "card" }, h("h2", {}, "Discovery"),
      h("p", { class: "muted" }, "Finds what people type into Google around your brand, competitors and topics. These show what people search for, not how many do."),
      h("div", { class: "row" }, plan, run), box, out);
  }

  function aiBox(connectionId) {
    var out = h("div");
    var board = h("div");
    var pct = function (x) { return Math.round(x * 100) + "%"; };

    function loadBoard() {
      return api("/connections/" + connectionId + "/ai/visibility").then(function (v) {
        if (v.answered === 0 && v.failed === 0) { board.replaceChildren(h("p", { class: "muted" }, "No AI answers stored yet. Plan a check below.")); return; }
        var rows = v.brands.map(function (b) {
          return h("tr", {}, h("td", {}, b.name, b.own ? " " : null, b.own ? badge("you", "active") : null), h("td", { class: "num" }, pct(b.mentionRate)), h("td", { class: "num" }, pct(b.shareOfVoice)), h("td", { class: "num" }, b.avgPosition === null ? "–" : b.avgPosition));
        });
        var cited = v.topCited.slice(0, 8).map(function (c) { return c.host + " (" + c.count + ")" + (c.own ? " ← yours" : ""); }).join(" · ");
        board.replaceChildren(
          v.answered < 20 ? h("div", { class: "notice" }, "Only " + v.answered + " answers so far. That is a few examples, not a measurement. Ask more questions or run it again over time before drawing conclusions.") : null,
          h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Brand"), h("th", { class: "num" }, "Named in answers"), h("th", { class: "num" }, "Share of mentions"), h("th", { class: "num" }, "Avg order"))), h("tbody", {}, rows))),
          h("p", { class: "muted" }, v.answered + " answers" + (v.failed ? " (" + v.failed + " failed)" : "") + " from " + v.engines.map(function (e) { return e.engine + " " + e.answered; }).join(", ") + " in the last " + v.windowDays + " days. Your pages were cited in " + pct(v.ownCitationRate) + " of answers."),
          h("p", { class: "muted" }, "Most cited sites: " + (cited || "none")));
      }).catch(function (e) { board.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); });
    }

    var plan = h("button", {}, "Plan an AI check");
    plan.addEventListener("click", function () {
      plan.disabled = true;
      api("/connections/" + connectionId + "/ai/plan?limit=20").then(function (p) {
        if (p.engines.length === 0) { out.replaceChildren(h("div", { class: "notice" }, "No AI engine is set up on this server. The operator adds a Perplexity and/or OpenAI API key first. Each answer is billed by that provider.")); return; }
        if (p.prompts.length === 0) { out.replaceChildren(h("div", { class: "notice" }, "Nothing to ask yet. Run discovery first so there are relevant questions.")); return; }
        var max = h("input", { type: "number", min: "0.1", max: "50", step: "0.1", id: "ai-max-" + connectionId, value: String(Math.max(0.5, Math.ceil(p.estimatedCostUsd * 12) / 10)), "aria-label": "Maximum cost in US dollars" });
        var run = h("button", { class: "primary" }, "Run it");
        run.addEventListener("click", function () {
          var limit = parseFloat(max.value);
          if (!(limit > 0)) return;
          if (!window.confirm("Ask " + p.prompts.length + " questions on " + p.engines.length + " engine(s)? Estimated about $" + p.estimatedCostUsd.toFixed(2) + ", never more than $" + limit.toFixed(2) + ". The providers bill this.")) return;
          run.disabled = true; run.textContent = "Asking…";
          api("/connections/" + connectionId + "/ai/run", { method: "POST", body: { confirm: true, max_cost_usd: limit, limit: 20 } }).then(function (r) {
            out.replaceChildren(h("div", { class: "notice " + (r.failed ? "bad" : "good") }, r.completed + " of " + r.planned + " answers stored, cost $" + r.costUsd.toFixed(2) + (r.stoppedReason ? ". Stopped: " + r.stoppedReason : "") + "."));
            return loadBoard();
          }).catch(function (e) { out.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); run.disabled = false; run.textContent = "Run it"; });
        });
        out.replaceChildren(
          h("p", {}, p.prompts.length + " questions × " + p.engines.map(function (e) { return e.label; }).join(" + ") + ", estimated cost about $" + p.estimatedCostUsd.toFixed(2) + ". Tracking: " + p.brands.join(", ") + "."),
          h("ol", {}, p.prompts.slice(0, 12).map(function (q) { return h("li", {}, q.prompt); })),
          p.prompts.length > 12 ? h("p", { class: "muted" }, "… and " + (p.prompts.length - 12) + " more.") : null,
          h("div", { class: "row" }, h("label", { for: "ai-max-" + connectionId }, "Never spend more than $"), max, run));
      }).catch(function (e) { out.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); }).then(function () { plan.disabled = false; });
    });

    loadBoard();
    return h("div", { class: "card" }, h("h2", {}, "AI visibility"),
      h("p", { class: "muted" }, "Asks AI assistants that search the web the questions people in your market ask, then records which brands they name and which sites they cite. Nobody can see real AI prompt volumes, so this measures how the answers look, not how many people ask."),
      board, h("div", { class: "row" }, plan), out);
  }

  function opportunitiesBox(connectionId) {
    var results = h("div");
    var intent = h("select", { "aria-label": "Intent filter" },
      [["", "All intents"], ["comparison", "Comparison"], ["buyer", "Buyer"], ["resource", "Template / resource"], ["how-to", "How-to"], ["definition", "Definition"], ["career", "Jobs / training"]].map(function (o) { return h("option", { value: o[0] }, o[1]); }));
    function load() {
      var q = "?limit=60" + (intent.value ? "&intent=" + encodeURIComponent(intent.value) : "");
      return api("/connections/" + connectionId + "/opportunities" + q).then(function (r) {
        if (r.items.length === 0) { results.replaceChildren(h("div", { class: "empty" }, r.considered === 0 ? "Nothing discovered yet. Run discovery first." : "Nothing relevant to this profile yet (" + r.considered + " phrases checked).")); return; }
        var rows = r.items.map(function (o) {
          return h("tr", {}, h("td", {}, o.phrase, o.matchedCompetitor ? h("div", { class: "muted" }, "competitor: " + o.matchedCompetitor) : (o.matchedTopic ? h("div", { class: "muted" }, "topic: " + o.matchedTopic) : null)),
            h("td", {}, badge(o.intent, o.intent === "comparison" || o.intent === "buyer" || o.intent === "resource" ? "active" : "pending")),
            h("td", {}, badge(o.gap, o.gap === "uncovered" ? "error" : o.gap === "thin" ? "pending" : "active")),
            h("td", { class: "num", title: o.volumeSource ? "measured " + o.volumeAsOf.slice(0, 10) + " · " + o.volumeSource : "no measured volume yet" }, o.volume === null ? "–" : o.volume.toLocaleString()),
            h("td", { class: "num" }, o.difficulty === null ? "–" : o.difficulty),
            h("td", { class: "num", title: "impressions and average position in your own Search Console / Bing data" }, o.siteImpressions === null ? "–" : o.siteImpressions.toLocaleString() + (o.sitePosition === null ? "" : " · #" + o.sitePosition), o.sitePage ? h("div", { class: "muted", title: o.sitePage }, shortPage(o.sitePage)) : null),
            h("td", { class: "num" }, o.score.toFixed(2)));
        });
        results.replaceChildren(h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Phrase"), h("th", {}, "Intent"), h("th", {}, "Your coverage"), h("th", { class: "num" }, "Searches / mo"), h("th", { class: "num" }, "Difficulty"), h("th", { class: "num" }, "Your site"), h("th", { class: "num" }, "Score"))), h("tbody", {}, rows))),
          h("p", { class: "muted" }, r.items.length + " shown of " + r.considered + " discovered; " + r.withVolume + " have a measured volume. Phrases are estimated (what people type). Volumes are measured, when present, with the date and source on hover. Coverage compares with your own page titles and focus keywords."));
      }).catch(function (e) { results.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); });
    }
    intent.addEventListener("change", load);
    load();

    // Measuring costs money, so it is two steps: a preview that spends nothing, then an explicit click.
    var measureOut = h("div");
    var check = h("button", {}, "Check what measuring would cost");
    check.addEventListener("click", function () {
      check.disabled = true;
      api("/connections/" + connectionId + "/measure", { method: "POST", body: {} }).then(function (r) {
        var p = r.preview;
        if (r.phrases === 0) { measureOut.replaceChildren(h("div", { class: "notice good" }, "Nothing left to measure: every relevant phrase already has a volume.")); return; }
        var lines = [h("p", {}, r.phrases + " relevant phrases have no measured volume yet (for example: " + r.sample.slice(0, 4).join(", ") + ")."),
          h("p", {}, p.cached + " are already known, " + p.toLookUp + " would be looked up in " + p.requests + " request" + (p.requests === 1 ? "" : "s") + ", estimated cost about $" + p.estimatedCostUsd.toFixed(2) + ".")];
        if (p.paidLookups === "disabled") {
          lines.push(h("div", { class: "notice" }, "Paid lookups are switched off on this server, so nothing can be bought. The operator can enable them (DataForSEO), or you can import volumes from a Keyword Planner export."));
        } else if (p.toLookUp > 0) {
          var go = h("button", { class: "primary" }, "Measure now (about $" + p.estimatedCostUsd.toFixed(2) + ")");
          go.addEventListener("click", function () {
            if (!window.confirm("Spend about $" + p.estimatedCostUsd.toFixed(2) + " to measure " + p.toLookUp + " phrases? Results are cached, so the same phrases are never bought twice.")) return;
            go.disabled = true;
            api("/connections/" + connectionId + "/measure", { method: "POST", body: { confirm: true } }).then(function (d) {
              measureOut.replaceChildren(h("div", { class: "notice good" }, "Measured " + d.result.measured + " phrases (" + d.result.noData + " had no data). Cost: $" + d.result.costUsd.toFixed(2) + "."));
              load();
            }).catch(function (e) { measureOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); });
          });
          lines.push(go);
        }
        measureOut.replaceChildren.apply(measureOut, lines);
      }).catch(function (e) { measureOut.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); }).then(function () { check.disabled = false; });
    });

    return h("div", { class: "card" }, h("h2", {}, "Opportunities"),
      h("p", { class: "muted" }, "Ranked by how much each phrase matters to this project: relevance to your topics and competitors, what the searcher wants, whether your pages already cover it, and the measured volume and difficulty when known."),
      h("div", { class: "row" }, intent, check), measureOut, results);
  }

  // ── search data (Search Console, Bing) ──────────────────────────────────────
  function viewSearch(holder) {
    return api("/search").then(function (r) {
      var gsc = r.sources.gsc, bing = r.sources.bing;
      var setup = [];
      if (!gsc.configured && !bing.configured) {
        setup.push(h("div", { class: "notice" }, "Not set up on this server yet. The operator adds a Google service account (for Search Console) and/or a Bing Webmaster API key to the server settings first. Until then, sites can't be added here."));
      }
      if (gsc.configured) {
        setup.push(h("div", { class: "notice good" }, "Search Console is ready. Before adding a site below, give this address read access: open Search Console → Settings → Users and permissions → Add user, paste ", h("strong", {}, gsc.clientEmail), " and choose Restricted (read only)."));
      }
      if (bing.configured) setup.push(h("p", { class: "muted" }, "Bing Webmaster is ready. The site must already be verified in your Bing Webmaster Tools account."));

      var site = h("input", { type: "text", id: "sd-site", placeholder: "https://blog.example.com/  or  sc-domain:example.com", autocomplete: "off" });
      var useG = h("input", { type: "checkbox", id: "sd-gsc", checked: gsc.configured ? true : null, disabled: gsc.configured ? null : true });
      var useB = h("input", { type: "checkbox", id: "sd-bing", disabled: bing.configured ? null : true });
      var agree = h("input", { type: "checkbox", id: "sd-consent" });
      var out = h("div");
      var go = h("button", { class: "primary", type: "submit" }, "Add site");
      var form = h("form", { class: "card", novalidate: true },
        h("h2", {}, "Add a site"),
        h("label", { for: "sd-site" }, "Site address as it appears in Search Console"), site,
        h("div", { class: "row" }, h("label", { class: "check", for: "sd-gsc" }, useG, h("span", {}, "Google Search Console")), h("label", { class: "check", for: "sd-bing" }, useB, h("span", {}, "Bing Webmaster"))),
        h("label", { class: "check", for: "sd-consent" }, agree, h("span", {}, r.consent.search_console)), go, out);
      form.addEventListener("submit", function (ev) {
        ev.preventDefault();
        out.replaceChildren();
        if (!agree.checked) { out.replaceChildren(h("div", { class: "notice bad", role: "alert" }, "Tick the box to agree to what Groundvolume will read.")); return; }
        go.disabled = true;
        api("/search/properties", { body: { site_url: site.value.trim(), gsc: useG.checked, bing: useB.checked, consent: true } })
          .then(function (j) { return api("/search/properties/" + j.property.id + "/sync", { method: "POST", body: {} }); })
          .then(function () { render(); })
          .catch(function (e) { out.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); go.disabled = false; });
      });

      var props = r.properties.length === 0
        ? h("div", { class: "empty card" }, "No sites yet. Add one below to see which searches already bring people to it.")
        : r.properties.map(function (p) { return propertyCard(p); });
      holder.replaceChildren(h("h1", {}, "Search data"),
        h("p", { class: "muted" }, "Your own real search results: which queries your sites appear for, how often, and at what position. Impressions show that people search for a phrase and see your site. They are not total search volume."),
        setup, props, form);
    });
  }

  function shortPage(u) {
    try { var x = new URL(u); return x.pathname + x.search; } catch (e) { return u; }
  }

  function propertyCard(p) {
    var result = h("div");
    var table = h("div");
    var wins = h("div");
    var sync = h("button", {}, "Sync now");
    sync.addEventListener("click", function () {
      sync.disabled = true; sync.textContent = "Syncing…";
      api("/search/properties/" + p.id + "/sync", { method: "POST", body: {} }).then(function (j) {
        result.replaceChildren(h("div", { class: "notice " + (j.results.every(function (x) { return x.status === "ok"; }) ? "good" : "bad") }, j.results.map(function (x) { return x.source + ": " + x.status + (x.message ? " (" + x.message + ")" : "") + (x.rows ? ", " + x.rows + " queries" : ""); }).join(" · ")));
        loadQueries(); loadWins();
      }).catch(function (e) { result.replaceChildren(h("div", { class: "notice bad", role: "alert" }, e.message)); }).then(function () { sync.disabled = false; sync.textContent = "Sync now"; });
    });
    var del = h("button", { class: "danger", onclick: function () {
      if (!window.confirm("Remove " + p.siteUrl + "? This deletes everything synced from it.")) return;
      api("/search/properties/" + p.id, { method: "DELETE" }).then(function () { render(); }).catch(function (e) { window.alert(e.message); });
    } }, "Remove");
    function loadQueries() {
      return api("/search/properties/" + p.id + "/queries?limit=25").then(function (r) {
        if (r.queries.length === 0) { table.replaceChildren(h("p", { class: "muted" }, "No queries yet. Click Sync now once access is granted.")); return; }
        table.replaceChildren(h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Query"), h("th", {}, "Source"), h("th", { class: "num" }, "Impressions"), h("th", { class: "num" }, "Clicks"), h("th", { class: "num" }, "Avg position"))),
          h("tbody", {}, r.queries.map(function (q) { return h("tr", {}, h("td", {}, q.query), h("td", {}, q.source), h("td", { class: "num" }, q.impressions.toLocaleString()), h("td", { class: "num" }, q.clicks.toLocaleString()), h("td", { class: "num" }, q.position === null ? "–" : q.position.toFixed(1))); })))),
          h("p", { class: "muted" }, "Top queries by impressions, " + r.queries[0].periodStart + " to " + r.queries[0].periodEnd + "."));
      }).catch(function () { /* the card still works without the table */ });
    }
    function loadWins() {
      return api("/search/properties/" + p.id + "/quick-wins?limit=25").then(function (r) {
        if (r.quickWins.length === 0) { wins.replaceChildren(); return; }
        wins.replaceChildren(h("h3", {}, "Quick wins"),
          h("p", { class: "muted" }, "Queries where you already rank on page one or two (positions 4 to 20). Improving the page that ranks is the cheapest traffic to win. Extra clicks assume about a 10% click rate in the top three: a rough guide, not a forecast."),
          h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Query"), h("th", {}, "Ranking page"), h("th", { class: "num" }, "Impressions"), h("th", { class: "num" }, "Position"), h("th", { class: "num" }, "Extra clicks"))),
            h("tbody", {}, r.quickWins.map(function (q) { return h("tr", {}, h("td", {}, q.query), h("td", { title: q.page || "" }, q.page ? shortPage(q.page) : "–"), h("td", { class: "num" }, q.impressions.toLocaleString()), h("td", { class: "num" }, q.position.toFixed(1)), h("td", { class: "num" }, q.upside.toLocaleString())); })))));
      }).catch(function () { /* optional extra */ });
    }
    loadQueries(); loadWins();
    var last = p.sync.map(function (s) { return s.source + ": " + s.status + (s.rows ? " (" + s.rows + " queries, " + new Date(s.syncedAt).toLocaleDateString() + ")" : ""); }).join(" · ");
    return h("div", { class: "card" }, h("div", { class: "row between" }, h("div", {}, h("strong", {}, p.siteUrl), h("div", { class: "muted" }, (p.useGsc ? "Search Console " : "") + (p.useBing ? "Bing " : "") + "· " + (last || "never synced"))), h("div", { class: "row" }, sync, del)), result, table, wins);
  }

  // ── activity ───────────────────────────────────────────────────────────────
  function viewActivity(holder) {
    return api("/consent-log").then(function (r) {
      var rows = r.events.map(function (e) { return h("tr", {}, h("td", {}, when(e.at)), h("td", {}, e.event), h("td", {}, e.detail || "")); });
      holder.replaceChildren(h("h1", {}, "Activity"), h("p", { class: "muted" }, "A permanent record of what you connected and disconnected."),
        r.events.length === 0 ? h("div", { class: "empty card" }, "Nothing yet.") : h("div", { class: "card scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "When"), h("th", {}, "Event"), h("th", {}, "Detail"))), h("tbody", {}, rows))));
    });
  }

  var justConnected = /[?&]connected=1/.test(window.location.search);
  if (justConnected) { try { window.history.replaceState(null, "", "/app"); } catch (e) { /* cosmetic only */ } }
  token = store("get");
  if (token) boot(); else showAuth();
})();
