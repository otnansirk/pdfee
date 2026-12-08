// PDFee website: language switch (ID/EN), download buttons for the visitor's system, guide tabs.
// No trackers. The only outside request is GitHub's public API, to show the latest version.
(() => {
  const REPO = "otnansirk/pdfee";
  const DL = `https://github.com/${REPO}/releases/latest/download/`;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  // ---------------------------------------------------------------------------
  // Language. Indonesian is written in the HTML; English lives here.
  // ---------------------------------------------------------------------------
  const EN = {
    "nav.uses": "Use cases", "nav.features": "Features", "nav.privacy": "Privacy", "nav.download": "Download", "nav.faq": "FAQ", "nav.cta": "Free download",
    "hero.title": "Get your PDFs done.<br /><span class=\"accent\">Your files stay on your computer.</span>",
    "hero.lead": "Sign a contract, fill in a form, add your company stamp, then send it off. It all happens on your own computer, without uploading your files to any website.",
    "hero.cta": "Download PDFee", "hero.ctaSub": "Windows, Mac and Linux", "hero.other": "Other systems",
    "hero.shotAlt": "The PDFee app",
    "end.other": "See all download options",
    "end.cta": "Download PDFee",
    "end.lead": "Free, no sign-up, and your documents stay on your own computer.",
    "end.title": "Try it on the next document you need to sign",
    "use.4a": "Permanently black out what isn't needed, then add a watermark like “For registration only”.",
    "use.4q": "“I need to send a copy of my ID, but not every detail should show.”",
    "use.3a": "Pick all the photos at once and PDFee puts them into one file. If it's large, compress it before sending.",
    "use.3q": "“Receipts and photos need to become one PDF for an expense claim.”",
    "use.2a": "Type straight into the fields, tick what's needed and save. No printing, filling in by pen and scanning it again.",
    "use.2q": "“This form has to be filled in and sent back as a PDF.”",
    "use.1a": "Open the PDF, add your signature and company stamp, and send it back by WhatsApp or email. No printing, no scanning.",
    "use.1q": "“A client sent a contract and needs it signed today.”",
    "use.lead": "Small chores that get fiddly, especially when the document matters.",
    "use.title": "Made for moments like these",
    "strip.offline": "Works offline", "strip.account": "No sign-up needed", "strip.ads": "No ads or trackers", "strip.limit": "Free &amp; open source",
    "feat.title": "What you'd look for on an online PDF site, right here",
    "feat.lead": "The difference: no waiting for uploads, and no wondering where your files end up.",
    "f.edit.t": "Edit existing text", "f.edit.d": "A typo in a name or number? Fix it right in the PDF, in a font made to match the original as closely as possible.",
    "f.sign.t": "Signatures", "f.sign.d": "Draw it once with your mouse, or snap a photo of your signature on paper. The background is cleaned up for you, so it looks neat.",
    "f.stamp.t": "Company stamps", "f.stamp.d": "Upload your company stamp once, then use it on any document. Ready-made stamps like APPROVED and PAID are there too.",
    "f.form.t": "Fill in forms", "f.form.d": "Type into fields, tick boxes and pick options, without printing it out and scanning it back in.",
    "f.redact.t": "Permanent redaction", "f.redact.d": "Hide ID numbers, bank accounts or personal details before you send a document. The text underneath is removed, not just covered by a black box.",
    "f.pages.t": "Organize pages", "f.pages.d": "Merge several PDFs, reorder, rotate, or drop the pages you don't need.",
    "f.split.t": "Split PDF", "f.split.d": "Keep only the pages you need, or split into one file per page.",
    "f.compress.t": "Compress PDF", "f.compress.d": "Shrink files so they fit email attachment limits and online upload forms.",
    "f.lock.t": "Password protection", "f.lock.d": "Add a password before sending a sensitive document. The content is encrypted with AES-256.",
    "f.wm.t": "Watermarks & page numbers", "f.wm.d": "Add a word like CONFIDENTIAL or a logo to every page, plus automatic page numbers.",
    "f.img.t": "Photos to PDF", "f.img.d": "Turn photos of IDs, receipts or phone scans into one tidy PDF, ready to send.",
    "f.share.t": "Share right away", "f.share.d": "Done editing? Send it straight to WhatsApp, Telegram or email. No saving first and hunting for the file afterwards.",
    "feat.also": "There's also a highlighter, freehand drawing, text search (Ctrl+F), dark mode and automatic drafts, so work you forgot to save can still be picked up again.",
    "priv.title": "Important documents shouldn't have to travel",
    "priv.lead": "Contracts, payslips, ID scans: plenty of documents you'd rather not upload to someone else's server. With PDFee, files are opened, edited and saved on your own computer. That's it.",
    "priv.1": "<b>No internet needed.</b> PDFee works fully offline and doesn't send your files anywhere.",
    "priv.2": "<b>Your original stays untouched.</b> Edits are saved as a new file, so the original is safe if you change your mind.",
    "priv.3": "<b>No account, no tracking.</b> Nothing to sign up for, and nothing records what you work on.",
    "priv.4": "<b>Open code.</b> Anyone can check how PDFee works, so you don't have to take our word for it.",
    "dl.title": "Ready to try it?", "dl.lead": "Free, with no sign-up. Choose your computer's system.",
    "dl.win.req": "Windows 10 and 11", "dl.win.btn": "Download installer (.exe)", "dl.win.alt": ".msi version for offices/IT",
    "dl.beta": "Beta", "dl.mac.req": "macOS 10.15+, Apple Silicon & Intel", "dl.mac.btn": "Download for Mac (.dmg)", "dl.mac.alt": "One file for every Mac",
    "dl.linux.req": "64-bit (x86_64)", "dl.linux.btn": "Ubuntu, Debian, Mint (.deb)", "dl.linux.rpm": "Fedora (.rpm)", "dl.linux.appimage": "Others (AppImage)",
    "dl.update": "Already using PDFee? Just install the new version over it. Your drafts, signatures and stamps stay.",
    "guide.title": "A warning the first time you open it? That's normal.",
    "guide.lead": "PDFee doesn't use a paid “code signing” certificate yet, so Windows and Mac don't recognize it. You only need to do this once.",
    "g.win.1t": "Open the downloaded file", "g.win.1d": "Double-click <code>PDFee-Windows-Setup.exe</code>. A blue “Windows protected your PC” screen appears.",
    "g.win.2t": "Click “More info”, then “Run anyway”", "g.win.2d": "The installer starts.",
    "g.win.3t": "Follow the installer", "g.win.3d": "PDFee appears in the Start menu. Open PDFs with right-click → Open with → PDFee.",
    "g.mac.1t": "Install the app", "g.mac.1d": "Open <code>PDFee-Mac.dmg</code> and drag the PDFee icon to the Applications folder.",
    "g.mac.2t": "Open it once, then close the message", "g.mac.2d": "Your Mac says the app can't be verified. Click “Done” or “OK”.",
    "g.mac.3t": "System Settings → Privacy & Security", "g.mac.3d": "Scroll down, click “Open Anyway” and enter your Mac password. Done — from now on PDFee opens normally.",
    "g.lin.1t": "Ubuntu, Debian, Mint", "g.lin.1d": "Double-click <code>PDFee-Linux.deb</code> and choose “Install”. Or in a terminal:",
    "g.lin.2t": "Fedora, openSUSE",
    "g.lin.3t": "AppImage (other distributions)", "g.lin.3d": "Right-click → Properties → allow running as a program, then double-click it.",
    "faq.title": "Frequently asked questions",
    "q1": "Is PDFee really free?", "a1": "Yes. No paid version, no limit on the number of files, and no watermark slipped in. PDFee is open-source software licensed under GPL-3.0.",
    "q2": "Are my files uploaded to the internet?", "a2": "No. Everything happens on your computer, and PDFee works without an internet connection.",
    "q3": "Why do Windows or Mac show a warning?", "a3": "Because PDFee doesn't use a code signing certificate yet, which costs quite a lot for a free project. Other apps without one get the same warning. See <a href=\"#pasang\">how to open it</a>; you only do it once.",
    "q4": "Are my signatures and stamps safe?", "a4": "Signatures and stamps you save stay on your computer and can only be read by your own user account.",
    "q5": "What if the app closes before I save?", "a5": "PDFee saves drafts automatically. Next time you open it, you can continue from the start screen.",
    "q6": "Is there a phone version?", "a6": "Not yet. PDFee is currently available for computers and laptops: Windows, Mac and Linux.",
    "q7": "How do I update to the latest version?", "a7": "Download it again from this page and install as usual. The old version is replaced; your data stays.",
    "foot.source": "Source code",
    // texts set from script
    "os.windows": "Download for Windows", "os.mac": "Download for Mac", "os.linux": "Download for Linux",
    "os.mobile": "PDFee is for computers", "os.mobileSub": "Open this page on your laptop",
    "os.sub.windows": "Windows 10 and 11 · free", "os.sub.mac": "Apple Silicon & Intel · free", "os.sub.linux": "Ubuntu, Debian, Mint (.deb) · free",
    "ver": (v, d) => `Latest version ${v} · ${d}`,
    "title": "PDFee — Get your PDFs done, your files stay on your computer",
  };
  const ID = {
    "os.windows": "Unduh untuk Windows", "os.mac": "Unduh untuk Mac", "os.linux": "Unduh untuk Linux",
    "os.mobile": "PDFee untuk komputer", "os.mobileSub": "Buka halaman ini di laptop Anda",
    "os.sub.windows": "Windows 10 dan 11 · gratis", "os.sub.mac": "Apple Silicon & Intel · gratis", "os.sub.linux": "Ubuntu, Debian, Mint (.deb) · gratis",
    "ver": (v, d) => `Versi terbaru ${v} · ${d}`,
    "title": document.title,
  };
  for (const el of $$("[data-i18n]")) ID[el.dataset.i18n] = el.innerHTML;
  for (const el of $$("[data-i18n-alt]")) ID[el.dataset.i18nAlt] = el.alt;

  let lang = localStorage.getItem("pdfee.lang") || (/^id\b|^ms\b/i.test(navigator.language || "") ? "id" : "en");
  const t = (k) => (lang === "en" ? EN : ID)[k] ?? ID[k];

  function applyLang() {
    document.documentElement.lang = lang;
    document.title = t("title");
    for (const el of $$("[data-i18n]")) {
      const v = t(el.dataset.i18n);
      if (v != null && el.id !== "dl-main-label" && el.id !== "dl-main-sub") el.innerHTML = v;
    }
    for (const el of $$("[data-i18n-alt]")) el.alt = t(el.dataset.i18nAlt);
    applyOs();
    showVersion();
  }
  $("#lang").addEventListener("click", () => {
    lang = lang === "id" ? "en" : "id";
    localStorage.setItem("pdfee.lang", lang);
    applyLang();
  });

  // ---------------------------------------------------------------------------
  // Downloads: straight from the latest GitHub release, no GitHub page in between.
  // ---------------------------------------------------------------------------
  for (const a of $$("[data-file]")) {
    a.href = DL + a.dataset.file;
    a.setAttribute("download", "");
  }

  const ua = navigator.userAgent || "";
  const platform = navigator.userAgentData?.platform || navigator.platform || "";
  const os = /Android|iPhone|iPad|iPod/i.test(ua) || (/Mac/.test(platform) && navigator.maxTouchPoints > 1) ? "mobile"
    : /Win/i.test(platform) || /Windows/i.test(ua) ? "windows"
    : /Mac/i.test(platform) || /Mac OS X/i.test(ua) ? "mac"
    : /Linux|X11|CrOS/i.test(platform + ua) ? "linux" : null;
  const MAIN_FILE = { windows: "PDFee-Windows-Setup.exe", mac: "PDFee-Mac.dmg", linux: "PDFee-Linux.deb" };
  const OS_ICON = {
    windows: $('[data-os="windows"] .os'), mac: $('[data-os="mac"] .os'), linux: $('[data-os="linux"] .os'),
  };

  function applyOs() {
    const main = $("#dl-main");
    if (!os) {
      $("#dl-main-label").innerHTML = t("hero.cta");
      $("#dl-main-sub").innerHTML = t("hero.ctaSub");
      return;
    }
    if (os === "mobile") {
      $("#dl-main-label").textContent = t("os.mobile");
      $("#dl-main-sub").textContent = t("os.mobileSub");
      main.href = "#unduh";
      main.removeAttribute("download");
      $("#dl-end").href = "#unduh";
      $("#dl-other").hidden = true;
      return;
    }
    $("#dl-main-label").textContent = t(`os.${os}`);
    $("#dl-main-sub").textContent = t(`os.sub.${os}`);
    main.href = DL + MAIN_FILE[os];
    main.setAttribute("download", "");
    $("#dl-end").href = main.href;
    $("#dl-end").setAttribute("download", "");
    $("#dl-main-ico").innerHTML = OS_ICON[os].outerHTML;
    $(`.dl-card[data-os="${os}"]`)?.classList.add("mine");
  }

  // Guide tabs: start on the visitor's system.
  function showTab(name) {
    for (const b of $$(".tab")) b.classList.toggle("on", b.dataset.tab === name);
    for (const p of $$(".tab-panel")) p.hidden = p.dataset.panel !== name;
  }
  for (const b of $$(".tab")) b.addEventListener("click", () => showTab(b.dataset.tab));
  if (os && os !== "mobile") showTab(os);

  // ---------------------------------------------------------------------------
  // Latest version (best effort; the page works without it).
  // ---------------------------------------------------------------------------
  let release = null;
  function showVersion() {
    if (!release) return;
    const d = new Date(release.published_at).toLocaleDateString(lang === "en" ? "en-GB" : "id-ID", { day: "numeric", month: "long", year: "numeric" });
    const el = $("#ver");
    el.textContent = t("ver")(release.tag_name.replace(/^v/, ""), d);
    el.hidden = false;
  }
  fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: "application/vnd.github+json" } })
    .then((r) => (r.ok ? r.json() : null))
    .then((r) => { if (r?.tag_name) { release = r; showVersion(); } })
    .catch(() => {});

  applyLang();
})();
