/**
 * i18n.js — Full-site English <-> German (EN | DE) switcher powered by Google Translate
 * with a clean custom toggle button in nav.js and hidden Google toolbar.
 */
(function () {
  // Hide Google Translate top banner & attribution cleanly
  const style = document.createElement('style');
  style.textContent = `
    .goog-te-banner-frame.skiptranslate,
    iframe.skiptranslate,
    #goog-gt-tt,
    .goog-te-balloon-frame {
      display: none !important;
    }
    body {
      top: 0px !important;
      position: static !important;
    }
    .goog-text-highlight {
      background: transparent !important;
      box-shadow: none !important;
    }
    #google_translate_element {
      display: none !important;
    }
  `;
  document.head.appendChild(style);

  function getCurrentLang() {
    const m = document.cookie.match(/(?:^|;\s*)googtrans=([^;]+)/);
    if (m && m[1] && m[1].endsWith('/de')) return 'de';
    return localStorage.getItem('roshni-lang') || 'en';
  }

  function setGoogTransCookie(lang) {
    const val = lang === 'de' ? '/en/de' : '/en/en';
    document.cookie = `googtrans=${val}; path=/`;
    const host = location.hostname;
    if (host && host.includes('.')) {
      document.cookie = `googtrans=${val}; path=/; domain=.${host}`;
    }
  }

  function updateToggleButtons(lang) {
    const btn = document.getElementById('langToggleBtn');
    if (btn) btn.textContent = lang === 'de' ? 'EN' : 'DE';
    const mob = document.getElementById('mobileLangToggleBtn');
    if (mob) {
      mob.textContent = lang === 'de'
        ? '🌐 Language: Deutsch (Switch to EN)'
        : '🌐 Language: English (Auf DE wechseln)';
    }
  }

  function triggerGoogleCombo(lang) {
    const combo = document.querySelector('.goog-te-combo');
    if (!combo) return false;
    combo.value = lang;
    combo.dispatchEvent(new Event('change'));
    return true;
  }

  window.toggleSiteLanguage = function () {
    const next = getCurrentLang() === 'de' ? 'en' : 'de';
    localStorage.setItem('roshni-lang', next);
    setGoogTransCookie(next);
    updateToggleButtons(next);
    if (!triggerGoogleCombo(next)) {
      location.reload();
    } else if (next === 'en') {
      // Ensure clean restore to original English
      setTimeout(() => {
        if (document.documentElement.classList.contains('translated-ltr')) {
          location.reload();
        }
      }, 250);
    }
  };

  window.getSiteLanguage = getCurrentLang;

  window.googleTranslateElementInit = function () {
    if (!window.google || !window.google.translate) return;
    new window.google.translate.TranslateElement(
      { pageLanguage: 'en', includedLanguages: 'en,de', autoDisplay: false },
      'google_translate_element'
    );
    const saved = getCurrentLang();
    updateToggleButtons(saved);
    if (saved === 'de') {
      setTimeout(() => triggerGoogleCombo('de'), 300);
    }
  };

  function mountTranslate() {
    if (!document.getElementById('google_translate_element')) {
      const div = document.createElement('div');
      div.id = 'google_translate_element';
      document.body.appendChild(div);
    }
    const saved = getCurrentLang();
    setGoogTransCookie(saved);
    updateToggleButtons(saved);

    if (!document.querySelector('script[src*="translate_a/element.js"]')) {
      const s = document.createElement('script');
      s.src = '//translate.google.com/translate_a/element.js?cb=googleTranslateElementInit';
      s.async = true;
      document.body.appendChild(s);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountTranslate);
  } else {
    mountTranslate();
  }
})();
