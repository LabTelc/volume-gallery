// Applies a stored light/dark override before first paint to avoid a flash of the
// wrong theme. With nothing stored, CSS follows the OS (prefers-color-scheme).
// Classic script, loaded from <head>. Key must match THEME_KEY in js/api.js.
(function () {
  try {
    var t = localStorage.getItem("vg_theme");
    if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
  } catch (e) { /* storage unavailable: just follow the OS */ }
  // The texts that are in a page's HTML (data-i18n) are English: hidden until js/i18n.js has put the user's language
  // in (css/style.css shows them anyway after a while). Key must match LANG_KEY in js/i18n.js.
  var l = null;
  try { l = localStorage.getItem("vg_lang"); } catch (e) { /* follow the browser */ }
  if (!/^en/i.test(l || navigator.language || "en")) document.documentElement.classList.add("i18n-pending");
})();
