/**
 * i18n.js — Lightweight English <-> German (EN | DE) translator for Roshni Association.
 * Persists selection in localStorage ('roshni-lang') and translates static + dynamic DOM text.
 */
(function () {
  const DE_MAP = {
    'Home': 'Startseite',
    'About Us': 'Über uns',
    'About Us & History': 'Über uns & Geschichte',
    'Audit Reports': 'Prüfberichte',
    'Audit & Financial Reports': 'Prüf- & Finanzberichte',
    'Projects': 'Projekte',
    'Our Initiatives & CBR': 'Unsere Initiativen & CBR',
    'Volunteer': 'Freiwillige',
    'Volunteer With Us': 'Freiwillig helfen',
    'Volunteer Opportunities': 'Freiwilligenarbeit',
    'Shop': 'Shop',
    'Artisanal Shop': 'Handwerksshop',
    'News & Media': 'Neuigkeiten & Medien',
    'Contact': 'Kontakt',
    'Contact Us': 'Kontaktieren Sie uns',
    'Contact & Location': 'Kontakt & Standort',
    'Contact Our Office': 'Unser Büro kontaktieren',
    '💛 Support Us': '💛 Unterstützen',
    'Support Us': 'Unterstützen Sie uns',
    'Donate Now': 'Jetzt spenden',
    'Explore Our Projects': 'Projekte entdecken',
    '🤝 Volunteer With Us': '🤝 Freiwillig helfen',
    'Become a Volunteer': 'Freiwilliger werden',
    'Learn About CBR': 'Mehr über CBR',
    'Read Article': 'Artikel lesen',
    'View More': 'Mehr ansehen',
    'Add to Cart': 'In den Warenkorb',
    'Checkout': 'Zur Kasse',
    'Subscribe': 'Abonnieren',
    'Send Message': 'Nachricht senden',
    'Explore Pages': 'Seiten entdecken',
    'Our Core Programs': 'Unsere Kernprogramme',
    'Get in Touch': 'Kontakt aufnehmen',
    'Society for the Welfare of Special Persons': 'Gesellschaft für das Wohl besonderer Menschen',
    'Society For Welfare of Special Persons': 'Gesellschaft für das Wohl besonderer Menschen',
    'Welfare of Special Persons': 'Wohl besonderer Menschen',
    'Community Volunteers': 'Gemeinschaftsfreiwillige',
    'Active Registered Volunteers': 'Aktive registrierte Freiwillige',
    'Years of Service': 'Jahre im Dienst',
    'Residents in Care': 'Bewohner in Betreuung',
    'Pupils Enrolled': 'Eingeschriebene Schüler',
    'Our Mission & Impact': 'Unsere Mission & Wirkung',
    'Latest News & Stories': 'Aktuelle Nachrichten & Geschichten',
    'Upcoming Events & Festivals': 'Kommende Veranstaltungen & Feste',
    'Our Artisanal Workshops': 'Unsere Handwerkswerkstätten',
    'Roshni Village Community': 'Roshni Dorf-Gemeinschaft',
    'Green Earth Waldorf School': 'Green Earth Waldorfschule',
    'Community Based Rehab (CBR)': 'Gemeindenahe Rehabilitation (CBR)',
    'Roshni Organic Bakery': 'Roshni Bio-Bäckerei',
    'Biodynamic Farm and Dairy': 'Biodynamischer Bauernhof & Molkerei',
    'Textile & Handloom Workshop': 'Textil- & Handweberei',
    'Carpentry & Wood Workshop': 'Schreinerei & Holzwerkstatt',
    'Art & Candle Workshop': 'Kunst- & Kerzenwerkstatt',
    'Sponsor a Child or Resident': 'Patenschaft übernehmen',
    'Become Part of Our Living Story': 'Werden Sie Teil unserer Geschichte',
    'Volunteer Application Form': 'Bewerbungsformular für Freiwillige',
    'Visiting Hours:': 'Besuchszeiten:',
    'By prior appointment only.': 'Nur nach vorheriger Terminvereinbarung.',
    'All Profiles': 'Alle Profile',
    'Board of Trustees': 'Kuratorium',
    'Community Living (House Parents)': 'Gemeinschaftsleben (Hauseltern)',
    'Staff & Workshop Masters': 'Mitarbeiter & Werkstattleiter',
    'Loading products…': 'Produkte werden geladen…',
    'No news published yet.': 'Noch keine Neuigkeiten veröffentlicht.',
    'No audit reports published yet.': 'Noch keine Prüfberichte veröffentlicht.'
  };

  const originalTextMap = new WeakMap();
  let currentLang = localStorage.getItem('roshni-lang') || 'en';
  let isApplying = false;

  function updateToggleButtons() {
    const btn = document.getElementById('langToggleBtn');
    if (btn) btn.textContent = currentLang === 'de' ? 'EN' : 'DE';
    const mob = document.getElementById('mobileLangToggleBtn');
    if (mob) mob.textContent = currentLang === 'de' ? '🌐 Language: Deutsch (Switch to EN)' : '🌐 Language: English (Auf DE wechseln)';
    document.documentElement.lang = currentLang;
  }

  function translateNode(node) {
    if (!node || node.nodeType !== Node.TEXT_NODE) return;
    const parent = node.parentElement;
    if (!parent || ['SCRIPT', 'STYLE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION'].includes(parent.tagName)) return;

    if (!originalTextMap.has(node)) {
      originalTextMap.set(node, node.nodeValue);
    }
    const orig = originalTextMap.get(node);
    const trimmed = orig.trim();
    if (!trimmed) return;

    if (currentLang === 'de') {
      if (DE_MAP[trimmed]) {
        const leading = orig.match(/^\s*/)[0];
        const trailing = orig.match(/\s*$/)[0];
        node.nodeValue = leading + DE_MAP[trimmed] + trailing;
      }
    } else {
      if (node.nodeValue !== orig) {
        node.nodeValue = orig;
      }
    }
  }

  function applyLanguage(root = document.body) {
    if (!root || isApplying) return;
    isApplying = true;
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      let n;
      while ((n = walker.nextNode())) {
        translateNode(n);
      }
      updateToggleButtons();
    } finally {
      isApplying = false;
    }
  }

  window.toggleSiteLanguage = function () {
    currentLang = currentLang === 'de' ? 'en' : 'de';
    localStorage.setItem('roshni-lang', currentLang);
    applyLanguage(document.body);
  };

  window.getSiteLanguage = function () {
    return currentLang;
  };

  function initI18n() {
    applyLanguage(document.body);
    let timer = null;
    const obs = new MutationObserver(() => {
      if (currentLang !== 'de') return;
      clearTimeout(timer);
      timer = setTimeout(() => applyLanguage(document.body), 120);
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initI18n);
  } else {
    initI18n();
  }
})();
