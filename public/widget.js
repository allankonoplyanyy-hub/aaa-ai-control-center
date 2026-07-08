/**
 * AAA AI — embeddable website chat widget.
 *
 * Usage on a client site:
 *   <script src="https://your-domain.com/widget.js" data-company="default"></script>
 * Optional: data-base, data-theme="light|dark", data-position="right|left",
 *           data-title, data-accent="#d8a84f".
 *
 * Renders inside a Shadow DOM so the host page's CSS can't break it. Messages go
 * to POST {base}/webhooks/{company}/website and the AI reply is shown inline.
 * Scoped strictly to the company slug — no access to other tenants.
 */
(function () {
  "use strict";
  var current = document.currentScript;

  function scriptOrigin() {
    try { return new URL(current.src).origin; } catch (e) { return location.origin; }
  }

  function mount(cfg) {
    cfg = cfg || {};
    var company = cfg.company;
    if (!company) { console.warn("[AAA Widget] data-company is required"); return; }
    var base = (cfg.base || scriptOrigin()).replace(/\/$/, "");
    var theme = cfg.theme === "dark" ? "dark" : "light";
    var position = cfg.position === "left" ? "left" : "right";
    var title = cfg.title || "Чат с AI-менеджером";
    var accent = cfg.accent || "#d8a84f";
    var storeKey = "aaa_widget_session_" + company;
    var sessionId = localStorage.getItem(storeKey);
    if (!sessionId) { sessionId = "web-" + Math.random().toString(36).slice(2) + Date.now().toString(36); localStorage.setItem(storeKey, sessionId); }

    var bg = theme === "dark" ? "#15181d" : "#ffffff";
    var fg = theme === "dark" ? "#e9edf2" : "#1d2127";
    var line = theme === "dark" ? "#2a2f37" : "#e6e8ec";
    var botBg = theme === "dark" ? "#1f242b" : "#f3f4f6";

    var host = document.createElement("div");
    host.setAttribute("data-aaa-widget", company);
    document.body.appendChild(host);
    var root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;

    var side = position === "left" ? "left:20px" : "right:20px";
    root.innerHTML =
      '<style>' +
      ':host,*{box-sizing:border-box;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif}' +
      '.fab{position:fixed;bottom:20px;' + side + ';width:58px;height:58px;border-radius:50%;background:' + accent + ';color:#1a1d22;border:none;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,.25);font-size:26px;z-index:2147483000}' +
      '.panel{position:fixed;bottom:90px;' + side + ';width:360px;max-width:calc(100vw - 32px);height:520px;max-height:calc(100vh - 120px);background:' + bg + ';color:' + fg + ';border:1px solid ' + line + ';border-radius:16px;box-shadow:0 18px 50px rgba(0,0,0,.3);display:none;flex-direction:column;overflow:hidden;z-index:2147483000}' +
      '.panel.open{display:flex}' +
      '.head{padding:14px 16px;background:' + accent + ';color:#1a1d22;font-weight:700;display:flex;justify-content:space-between;align-items:center}' +
      '.head button{background:transparent;border:none;color:#1a1d22;font-size:20px;cursor:pointer;line-height:1}' +
      '.log{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:10px}' +
      '.msg{max-width:85%;padding:9px 12px;border-radius:12px;font-size:14px;line-height:1.4;white-space:pre-wrap;word-wrap:break-word}' +
      '.bot{align-self:flex-start;background:' + botBg + ';color:' + fg + '}' +
      '.user{align-self:flex-end;background:' + accent + ';color:#1a1d22}' +
      '.form{display:flex;gap:8px;padding:12px;border-top:1px solid ' + line + '}' +
      '.form input{flex:1;background:transparent;color:' + fg + ';border:1px solid ' + line + ';border-radius:10px;padding:10px 12px;font-size:14px;outline:none}' +
      '.form button{background:' + accent + ';color:#1a1d22;border:none;border-radius:10px;padding:0 16px;font-weight:700;cursor:pointer}' +
      '.powered{font-size:11px;opacity:.6;text-align:center;padding:0 0 8px}' +
      '</style>' +
      '<button class="fab" aria-label="Открыть чат">💬</button>' +
      '<div class="panel" role="dialog" aria-label="' + esc(title) + '">' +
      '<div class="head"><span>' + esc(title) + '</span><button class="x" aria-label="Закрыть">×</button></div>' +
      '<div class="log"></div>' +
      '<form class="form"><input type="text" placeholder="Напишите сообщение…" autocomplete="off"/><button type="submit">→</button></form>' +
      '<div class="powered">AAA AI</div>' +
      '</div>';

    var fab = root.querySelector(".fab");
    var panel = root.querySelector(".panel");
    var log = root.querySelector(".log");
    var form = root.querySelector(".form");
    var input = form.querySelector("input");
    var greeted = false;

    function esc2(s) { return String(s == null ? "" : s); }
    function add(role, text) {
      var d = document.createElement("div");
      d.className = "msg " + (role === "user" ? "user" : "bot");
      d.textContent = esc2(text);
      log.appendChild(d); log.scrollTop = log.scrollHeight;
      return d;
    }
    function open() {
      panel.classList.add("open");
      if (!greeted) { greeted = true; add("bot", "Здравствуйте! Чем можем помочь? Напишите ваш вопрос — AI-менеджер ответит."); }
      setTimeout(function () { input.focus(); }, 50);
    }
    function close() { panel.classList.remove("open"); }
    fab.addEventListener("click", function () { panel.classList.contains("open") ? close() : open(); });
    root.querySelector(".x").addEventListener("click", close);

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var text = input.value.trim();
      if (!text) return;
      input.value = "";
      add("user", text);
      var typing = add("bot", "…");
      fetch(base + "/webhooks/" + encodeURIComponent(company) + "/website", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: text, session_id: sessionId })
      }).then(function (r) { return r.json().catch(function () { return {}; }); })
        .then(function (j) {
          typing.textContent = j && j.reply ? j.reply : "Спасибо! Менеджер скоро ответит.";
          log.scrollTop = log.scrollHeight;
        }).catch(function () {
          typing.textContent = "Не удалось отправить. Проверьте соединение и попробуйте ещё раз.";
        });
    });

    return { open: open, close: close, host: host };
  }

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]; }); }

  // Public API for programmatic mount (used by the admin test button).
  window.AAAWidget = { mount: mount };

  // Auto-mount from the script tag's data-* attributes.
  if (current && current.dataset && current.dataset.company) {
    mount({
      company: current.dataset.company,
      base: current.dataset.base,
      theme: current.dataset.theme,
      position: current.dataset.position,
      title: current.dataset.title,
      accent: current.dataset.accent
    });
  }
})();
