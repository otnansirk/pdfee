// Runs before the page is drawn, so a dark theme never flashes white first.
(function () {
  var pref = null;
  try { pref = localStorage.getItem("pdfee.theme"); } catch (e) {}
  var dark = pref ? pref === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = dark ? "dark" : "light";
})();
