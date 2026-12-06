/**
 * Reefer Charter Core PRO - Static English Runtime (Tri-modal I18N Engine)
 * High-performance synchronous maritime translation runtime for conventional reefer shipping.
 */

// WeakMaps for zero-collision original text & attribute preservation
const origTextByNode = new WeakMap();
const origAttrsByElement = new WeakMap();

// Active mutation observer instance
let enMutationObserver = null;
let isApplyingStaticI18n = false;
let rafDebounceId = null;

// Dynamic pattern recognizers for maritime/reefer values and concatenations
export const DYNAMIC_EN_PATTERNS = [
  // Compound sentences and advisory blocks (must precede single unit substitutions)
  {
    regex: /Escenario\s*preventivo\s*para\s*POD\s*\(([^)]+)\):\s*reservar\s*\+(\d+)\s*(?:d[íi]as|days)\s*por\s*demora\s*portuaria\s*y\s*\+(\d+)%\s*de\s*bunker\.\s*Sugerencia:\s*incorporar\s*BAF\s*y\s*definir\s*WWD\/WIPON-WIBON\s*antes\s*de\s*cerrar\s*el\s*Fixture\s*Recap\.?/gi,
    replace: 'Preventive scenario for POD ($1): reserve +$2 days for port demurrage and +$3% bunker. Suggestion: incorporate BAF and define WWD/WIPON-WIBON before finalizing the Fixture Recap.'
  },
  {
    regex: /Riesgo\s*clim[áa]tico\s*detectado\s*en\s*POD\s*\(([^)]+)\)(?:,\s*con\s*oleaje\s*previsto\s*de\s*hasta\s*([\d.]+)\s*m)?\.\s*Sugerencia:\s*a[ñn]adir\s*cl[áa]usula\s*WWD\s*\(Weather\s*Working\s*Days\)\s*estricta,\s*protecci[óo]n\s*WIPON\/WIBON\s*y\s*BAF\s*para\s*absorber\s*la\s*variaci[óo]n\s*del\s*bunker\.?/gi,
    replace: 'Weather risk detected at POD ($1)$2. Suggestion: add strict WWD (Weather Working Days) clause, WIPON/WIBON protection and BAF to absorb bunker variation.'
  },
  {
    regex: /⚡?\s*Buque\s*auto-?dimensionado\s*a\s*(-?\d+(?:\.\d+)?)\s*DWT\s*seg[úu]n\s*requerimientos\s*volum[ée]tricos\s*\(Reefer\)\.?/gi,
    replace: '⚡ Vessel auto-sized to $1 DWT based on volumetric requirements (Reefer).'
  },
  {
    regex: /⚡?\s*Buque\s*auto-?dimensionado\s*a\s*(-?\d+(?:\.\d+)?)\s*DWT\s*seg[úu]n\s*exigencias\s*volum[ée]tricas\.?/gi,
    replace: '⚡ Vessel auto-sized to $1 DWT based on volumetric requirements.'
  },
  {
    regex: /⚡?\s*Buque\s*auto-?dimensionado\s*a\s*(-?\d+(?:\.\d+)?)\s*DWT/gi,
    replace: '⚡ Vessel auto-sized to $1 DWT'
  },

  // Transit & Sea/Port breakdown
  {
    regex: /(-?\d+(?:\.\d+)?)\s*d(?:ías)?\s*·\s*Mar\s*(-?\d+(?:\.\d+)?)\s*·\s*Puerto\s*(-?\d+(?:\.\d+)?)/gi,
    replace: '$1 d · Sea $2 · Port $3'
  },
  {
    regex: /(-?\d+(?:\.\d+)?)\s*d(?:ías|ias)\s*mar/gi,
    replace: '$1 sea days'
  },
  {
    regex: /(-?\d+(?:\.\d+)?)\s*d(?:ías|ias)\s*puerto/gi,
    replace: '$1 port days'
  },
  {
    regex: /(-?\d+(?:\.\d+)?)\s*d(?:ías|ias)\s*de\s*plancha/gi,
    replace: '$1 laytime days'
  },
  {
    regex: /(-?\d+(?:\.\d+)?)\s*d(?:ías|ias)\b/gi,
    replace: '$1 days'
  },
  {
    regex: /(-?\d+(?:\.\d+)?)\s*horas\b/gi,
    replace: '$1 hours'
  },

  // Temperatures & Pulp ranges
  {
    regex: /(-?\d+(?:\.\d+)?)\s*°C\s*(?:a|hasta|-)\s*(-?\d+(?:\.\d+)?)\s*°C/gi,
    replace: '$1 °C to $2 °C'
  },
  {
    regex: /Temperatura\s*(?:de\s*)?pulpa:?\s*(-?\d+(?:\.\d+)?)\s*°C/gi,
    replace: 'Pulp Temperature: $1 °C'
  },
  {
    regex: /Temperatura\s*(?:objetivo|deseada):?\s*(-?\d+(?:\.\d+)?)\s*°C/gi,
    replace: 'Target Temperature: $1 °C'
  },

  // Reefer volumes & Packaging
  {
    regex: /(-?\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\s*cbft|k\s*pies\s*c[úu]bicos)/gi,
    replace: '$1k cbft'
  },
  {
    regex: /(-?\d+(?:,\d+)*(?:\.\d+)?)\s*(?:cbft|pies\s*c[úu]bicos)/gi,
    replace: '$1 cbft'
  },
  {
    regex: /(-?\d+(?:,\d+)*(?:\.\d+)?)\s*palets?\b/gi,
    replace: '$1 pallets'
  },
  {
    regex: /(-?\d+(?:,\d+)*(?:\.\d+)?)\s*cajas\b/gi,
    replace: '$1 cartons'
  },

  // Tariffs & Freight Rates
  {
    regex: /¢\/cbft\/mes/gi,
    replace: '¢/cbft/month'
  },
  {
    regex: /\$\/(?:cbft|pie\s*c[úu]bico)/gi,
    replace: '$/cbft'
  },
  {
    regex: /\$\/(?:pallet|palet)/gi,
    replace: '$/pallet'
  },
  {
    regex: /\$\/(?:MT|tonelada|TM)/gi,
    replace: '$/MT'
  },
  {
    regex: /\$\/(?:d[íi]a|dia)/gi,
    replace: '$/day'
  },
  {
    regex: /USD\/(?:d[íi]a|dia)/gi,
    replace: 'USD/day'
  },

  // Bunker, Scrubber & Plant energy
  {
    regex: /ECO-SPEED\s*·\s*Sin\s*scrubber/gi,
    replace: 'ECO-SPEED · No scrubber'
  },
  {
    regex: /ECO-SPEED\s*·\s*Con\s*scrubber/gi,
    replace: 'ECO-SPEED · With scrubber'
  },
  {
    regex: /FULL-SPEED\s*·\s*Sin\s*scrubber/gi,
    replace: 'FULL-SPEED · No scrubber'
  },
  {
    regex: /FULL-SPEED\s*·\s*Con\s*scrubber/gi,
    replace: 'FULL-SPEED · With scrubber'
  },
  {
    regex: /Consumo\s*Navegaci[óo]n/gi,
    replace: 'Sea Consumption'
  },
  {
    regex: /Consumo\s*Puerto/gi,
    replace: 'Port Consumption'
  },
  {
    regex: /Consumo\s*Planta\s*(?:Fr[íi]o|Frigor[íi]fica|Reefer)/gi,
    replace: 'Reefer Plant Consumption'
  },

  // Warnings, Alerts & Maritime operational phrases
  {
    regex: /Riesgo\s*de\s*demora/gi,
    replace: 'Demurrage Risk'
  },
  {
    regex: /Alerta\s*de\s*calado/gi,
    replace: 'Draft Alert'
  },
  {
    regex: /Alerta\s*de\s*temperatura/gi,
    replace: 'Temperature Alert'
  },
  {
    regex: /Rotura\s*de\s*cadena\s*de\s*fr[íi]o/gi,
    replace: 'Cold Chain Failure'
  },
  {
    regex: /Cadena\s*de\s*fr[íi]o/gi,
    replace: 'Cold Chain'
  },
  {
    regex: /Tratamiento\s*en\s*fr[íi]o/gi,
    replace: 'Cold Treatment'
  },
  {
    regex: /Atm[óo]sfera\s*Controlada/gi,
    replace: 'Controlled Atmosphere (CA)'
  }
];

// Technical tags to skip during text-node traversal
const TECHNICAL_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'CODE',
  'PRE',
  'SVG',
  'NOSCRIPT',
  'TEMPLATE',
  'INPUT',
  'TEXTAREA'
]);

/**
 * Get the current active language across the ecosystem
 */
let memoryActiveLang = 'es';

/**
 * Get the current active language across the ecosystem
 */
export function getActiveLanguage() {
  const g = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null);
  if (g && typeof g.getActiveLanguage === 'function' && g.getActiveLanguage !== getActiveLanguage) {
    return (g.getActiveLanguage() || memoryActiveLang || 'es').toLowerCase();
  }
  try {
    if (g && g.localStorage) {
      return (
        g.localStorage.getItem('reefer_lang') ||
        g.localStorage.getItem('seacharter_lang') ||
        g.localStorage.getItem('core_pro_lang') ||
        g.localStorage.getItem('rodahmar_lang') ||
        (g.document && g.document.documentElement && g.document.documentElement.lang) ||
        memoryActiveLang ||
        'es'
      ).toLowerCase();
    }
  } catch (e) {}
  return ((g && g.document && g.document.documentElement && g.document.documentElement.lang) || memoryActiveLang || 'es').toLowerCase();
}

/**
 * Persist the active language and notify all ecosystem listeners
 */
export function setActiveLanguage(lang) {
  const normalized = (lang || 'es').toLowerCase();
  memoryActiveLang = normalized;
  const g = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null);
  if (g) {
    try {
      if (g.localStorage) {
        g.localStorage.setItem('reefer_lang', normalized);
        g.localStorage.setItem('seacharter_lang', normalized);
        g.localStorage.setItem('core_pro_lang', normalized);
        g.localStorage.setItem('rodahmar_lang', normalized);
      }
    } catch (e) {}

    if (typeof g.dispatchEvent === 'function') {
      const detail = { language: normalized, lang: normalized };
      g.dispatchEvent(new CustomEvent('language:change', { detail }));
      g.dispatchEvent(new CustomEvent('seacharter:language-change', { detail }));
      g.dispatchEvent(new CustomEvent('core-pro:language-change', { detail }));
    }
  }
  return normalized;
}

/**
 * Get active dictionary
 */
function getDictionary() {
  if (typeof window !== 'undefined' && (window.__REEFER_EN_DICT__ || window.__SEACHARTER_EN_DICT__ || window.UI_TRANSLATIONS)) {
    return window.__REEFER_EN_DICT__ || window.__SEACHARTER_EN_DICT__ || window.UI_TRANSLATIONS;
  }
  if (typeof globalThis !== 'undefined' && (globalThis.__REEFER_EN_DICT__ || globalThis.__SEACHARTER_EN_DICT__ || globalThis.UI_TRANSLATIONS)) {
    return globalThis.__REEFER_EN_DICT__ || globalThis.__SEACHARTER_EN_DICT__ || globalThis.UI_TRANSLATIONS;
  }
  return {};
}

// Lowercase cache for fast case-insensitive lookup
let lowerCaseIndex = null;
let lastDictRef = null;

function getLowerCaseIndex(dict) {
  if (lowerCaseIndex && lastDictRef === dict) return lowerCaseIndex;
  lowerCaseIndex = new Map();
  lastDictRef = dict;
  for (const [k, v] of Object.entries(dict)) {
    if (k && v && typeof v === 'string') {
      lowerCaseIndex.set(k.toLowerCase(), v);
    }
  }
  return lowerCaseIndex;
}

/**
 * Synchronous English translation lookup
 * @param {string} text - The text to translate
 * @param {string} [lang] - Language code (defaults to active ecosystem language)
 * @returns {string} Translated or original text
 */
export function tr(text, lang) {
  const targetLang = (lang || getActiveLanguage()).toLowerCase();
  if (targetLang !== 'en') {
    return text;
  }

  if (text == null || typeof text !== 'string') return text;
  if (!text.trim() || !isNaN(Number(text))) return text;

  const dict = getDictionary();

  // 1. Exact match
  if (dict[text] && typeof dict[text] === 'string') {
    return dict[text];
  }

  // 2. Whitespace and newline normalization
  const leadingWs = text.match(/^\s*/)[0];
  const trailingWs = text.match(/\s*$/)[0];
  const normalized = text.trim().replace(/\s+/g, ' ');

  if (dict[normalized] && typeof dict[normalized] === 'string') {
    return leadingWs + dict[normalized] + trailingWs;
  }

  // 3. Case-insensitive fallback (preserving ALL-CAPS if original was uppercase)
  const lCaseMap = getLowerCaseIndex(dict);
  const lowerNorm = normalized.toLowerCase();
  if (lCaseMap.has(lowerNorm)) {
    const matched = lCaseMap.get(lowerNorm);
    const isAllUpper = normalized === normalized.toUpperCase() && /[A-ZÁÉÍÓÚÑ]/.test(normalized);
    const res = isAllUpper ? matched.toUpperCase() : matched;
    return leadingWs + res + trailingWs;
  }

  // 4. Dynamic Regex Patterns
  let dynamicRes = text;
  let matchedDynamic = false;
  for (const pat of DYNAMIC_EN_PATTERNS) {
    pat.regex.lastIndex = 0;
    const next = dynamicRes.replace(pat.regex, pat.replace);
    if (next !== dynamicRes) {
      dynamicRes = next;
      matchedDynamic = true;
    }
  }

  if (matchedDynamic) {
    return dynamicRes;
  }

  return text;
}

/**
 * Synchronous DOM translation without blocking by .notranslate
 * @param {HTMLElement|Document} [root] - Root element to translate
 */
export function applyStaticEnglishToDom(root) {
  if (typeof document === 'undefined') return;
  const targetRoot = root || document.body || document.documentElement;
  if (!targetRoot) return;

  const activeLang = getActiveLanguage();
  if (activeLang !== 'en') return;

  // 1. Text nodes walker
  const walker = document.createTreeWalker(
    targetRoot,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) {
          return NodeFilter.FILTER_REJECT;
        }
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (TECHNICAL_TAGS.has(parent.tagName)) {
          return NodeFilter.FILTER_REJECT;
        }
        if (parent.closest('[data-no-static-i18n="true"]')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    }
  );

  let textNode = walker.nextNode();
  while (textNode) {
    if (!origTextByNode.has(textNode)) {
      origTextByNode.set(textNode, textNode.nodeValue);
    }
    const original = origTextByNode.get(textNode);
    const translated = tr(original, 'en');
    if (translated !== textNode.nodeValue) {
      textNode.nodeValue = translated;
    }
    textNode = walker.nextNode();
  }

  // 2. Input/Textarea/Button attributes (placeholder, title, aria-label)
  const attrElements = targetRoot.querySelectorAll(
    'input, textarea, button, select, option, a, [placeholder], [title], [aria-label], [data-i18n], [data-i18n-placeholder], [data-i18n-title]'
  );

  for (let i = 0; i < attrElements.length; i++) {
    const el = attrElements[i];
    if (el.closest('[data-no-static-i18n="true"]')) continue;

    if (!origAttrsByElement.has(el)) {
      origAttrsByElement.set(el, {
        placeholder: el.getAttribute('placeholder') || null,
        title: el.getAttribute('title') || null,
        ariaLabel: el.getAttribute('aria-label') || null
      });
    }

    const saved = origAttrsByElement.get(el);

    // Placeholder
    if (saved.placeholder) {
      const translated = tr(saved.placeholder, 'en');
      if (translated && translated !== el.getAttribute('placeholder')) {
        el.setAttribute('placeholder', translated);
      }
    }

    // Title
    if (saved.title) {
      const translated = tr(saved.title, 'en');
      if (translated && translated !== el.getAttribute('title')) {
        el.setAttribute('title', translated);
      }
    }

    // Aria-label
    if (saved.ariaLabel) {
      const translated = tr(saved.ariaLabel, 'en');
      if (translated && translated !== el.getAttribute('aria-label')) {
        el.setAttribute('aria-label', translated);
      }
    }

    // Option text (without touching option.value!)
    if (el.tagName === 'OPTION') {
      if (!origTextByNode.has(el)) {
        origTextByNode.set(el, el.textContent);
      }
      const origOptText = origTextByNode.get(el);
      const translatedOpt = tr(origOptText, 'en');
      if (translatedOpt && translatedOpt !== el.textContent) {
        el.textContent = translatedOpt;
      }
    }
  }
}

/**
 * Lightweight MutationObserver active exclusively in 'en'
 */
export function startStaticEnglishObserver() {
  if (typeof window === 'undefined' || typeof MutationObserver === 'undefined') return;

  if (enMutationObserver) {
    enMutationObserver.disconnect();
    enMutationObserver = null;
  }

  if (getActiveLanguage() !== 'en') {
    return;
  }

  enMutationObserver = new MutationObserver(() => {
    if (isApplyingStaticI18n) return;
    if (getActiveLanguage() !== 'en') {
      stopStaticEnglishObserver();
      return;
    }

    if (rafDebounceId) {
      cancelAnimationFrame(rafDebounceId);
    }

    rafDebounceId = requestAnimationFrame(() => {
      isApplyingStaticI18n = true;
      try {
        applyStaticEnglishToDom(document.body);
      } finally {
        isApplyingStaticI18n = false;
      }
    });
  });

  if (document.body) {
    enMutationObserver.observe(document.body, { childList: true, subtree: true });
  }
}

/**
 * Stop English MutationObserver
 */
export function stopStaticEnglishObserver() {
  if (enMutationObserver) {
    enMutationObserver.disconnect();
    enMutationObserver = null;
  }
  if (rafDebounceId) {
    cancelAnimationFrame(rafDebounceId);
    rafDebounceId = null;
  }
}

/**
 * DataBridge fetch interceptor to propagate X-Maritime-Lang and uiLanguage
 */
export function installDataBridgeLanguageInterceptor() {
  if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  if (window.__dataBridgeLangInterceptorInstalled) return;
  window.__dataBridgeLangInterceptorInstalled = true;

  const originalFetch = window.fetch;
  window.fetch = async function (resource, init) {
    const activeLang = getActiveLanguage();
    const urlString = typeof resource === 'string' ? resource : resource instanceof Request ? resource.url : String(resource || '');

    // Check if target is a DataBridge endpoint
    const isDataBridge =
      urlString.includes('calm-shortbread-55bcfc.netlify.app') ||
      urlString.includes('/api/cerebro-ia') ||
      urlString.includes('/api/madre-chat') ||
      urlString.includes('/api/vessels-lookup') ||
      urlString.includes('/api/obtener-buques') ||
      urlString.includes('/api/guardar-buque') ||
      urlString.includes('/api/export-to-bridge') ||
      urlString.includes('/api/databridge') ||
      urlString.includes('/api/vessel') ||
      urlString.includes('/api/market') ||
      urlString.includes('/api/audit');

    if (!isDataBridge) {
      return originalFetch.apply(this, arguments);
    }

    const modifiedInit = Object.assign({}, init);
    const headers = new Headers(modifiedInit.headers || (resource instanceof Request ? resource.headers : {}));

    // Attach X-Maritime-Lang header
    headers.set('X-Maritime-Lang', activeLang);
    modifiedInit.headers = headers;

    // In JSON bodies, inject uiLanguage and lang
    if (modifiedInit.body && typeof modifiedInit.body === 'string') {
      try {
        const parsed = JSON.parse(modifiedInit.body);
        if (parsed && typeof parsed === 'object') {
          parsed.uiLanguage = parsed.uiLanguage || activeLang;
          parsed.lang = parsed.lang || activeLang;
          if (parsed.UserContext && typeof parsed.UserContext === 'object') {
            parsed.UserContext.locale = activeLang;
            parsed.UserContext.uiLanguage = activeLang;
          }
          modifiedInit.body = JSON.stringify(parsed);
        }
      } catch (e) {
        // Not a JSON string; leave unmodified
      }
    }

    return originalFetch.call(this, resource, modifiedInit);
  };
}

/**
 * Initialize the complete Static English Runtime
 */
export function initStaticEnglishRuntime() {
  if (typeof window === 'undefined') return;

  // Expose globally
  window.tr = tr;
  window.applyStaticEnglishToDom = applyStaticEnglishToDom;
  window.getActiveLanguage = getActiveLanguage;
  window.setActiveLanguage = setActiveLanguage;
  window.startStaticEnglishObserver = startStaticEnglishObserver;
  window.stopStaticEnglishObserver = stopStaticEnglishObserver;
  window.DYNAMIC_EN_PATTERNS = DYNAMIC_EN_PATTERNS;

  // Install DataBridge language propagation
  installDataBridgeLanguageInterceptor();

  // Listen for language changes to start/stop observer and re-apply
  window.addEventListener('language:change', (e) => {
    const lang = e?.detail?.language || getActiveLanguage();
    if (lang === 'en') {
      applyStaticEnglishToDom(document.body);
      startStaticEnglishObserver();
    } else {
      stopStaticEnglishObserver();
    }
  });

  // Initial execution if 'en' is active
  if (getActiveLanguage() === 'en') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        applyStaticEnglishToDom(document.body);
        startStaticEnglishObserver();
      });
    } else {
      applyStaticEnglishToDom(document.body);
      startStaticEnglishObserver();
    }
  }
}

// Auto-initialize when loaded
if (typeof window !== 'undefined') {
  initStaticEnglishRuntime();
}
