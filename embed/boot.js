// The theme before the first paint (a classic script, so it runs before the page shows): ?theme=
// light or dark, else the system's. embed/embed.js keeps it in step afterwards.
(function () {
  var t = null;
  try { t = new URLSearchParams(location.search).get('theme'); } catch (e) { /* no params */ }
  if (t !== 'light' && t !== 'dark') {
    try { t = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'; } catch (e) { t = 'dark'; }
  }
  document.documentElement.dataset.theme = t;
})();
