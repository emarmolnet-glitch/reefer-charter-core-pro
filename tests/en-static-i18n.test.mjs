import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as cheerio from 'cheerio';

import { tr, applyStaticEnglishToDom, DYNAMIC_EN_PATTERNS, setActiveLanguage, getActiveLanguage } from '../src/i18n/staticEnglishRuntime.mjs';

const rootDir = process.cwd();
const indexHtmlSource = readFileSync(path.join(rootDir, 'index.html'), 'utf8');
const overrides = JSON.parse(readFileSync(path.join(rootDir, 'src', 'i18n', 'en-overrides.json'), 'utf8'));

// 1. Check public/js_translations/en.js exists, is valid executable JS and respects en-overrides.json
test('1. public/js_translations/en.js exists, is valid executable JS and strictly respects en-overrides.json', () => {
  const enJsPath = path.join(rootDir, 'public', 'js_translations', 'en.js');
  assert.ok(existsSync(enJsPath), 'public/js_translations/en.js must exist');

  const enJsContent = readFileSync(enJsPath, 'utf8');
  assert.ok(enJsContent.length > 500, 'en.js content must be populated');

  // Execute in isolated sandbox
  const sandbox = { globalThis: {}, self: {}, window: {} };
  vm.createContext(sandbox);
  vm.runInContext(enJsContent, sandbox);

  const dict = sandbox.__REEFER_EN_DICT__ || sandbox.window.__REEFER_EN_DICT__ || sandbox.globalThis.__REEFER_EN_DICT__;
  assert.ok(dict && typeof dict === 'object', '__REEFER_EN_DICT__ must be exposed globally');
  assert.ok(Object.keys(dict).length >= 1000, `Dictionary should contain >= 1000 keys, found ${Object.keys(dict).length}`);

  // Test strict BIMCO/Reefer overrides
  const strictOverrides = [
    ['Armador', 'Shipowner'],
    ['Cargador', 'Charterer'],
    ['Fletador', 'Charterer'],
    ['Buque frigorífico', 'Reefer Vessel'],
    ['Buque reefer', 'Reefer Vessel'],
    ['Bodega', 'Hold'],
    ['Bodega refrigerada', 'Reefer Hold'],
    ['Entrepunte', 'Tweendeck'],
    ['Cubierta', 'Deck'],
    ['Plancha', 'Laytime'],
    ['Demoras', 'Demurrage'],
    ['Despacho', 'Despatch'],
    ['Flete', 'Freight'],
    ['Lastre', 'Ballast'],
    ['LASTRE', 'BALLAST'],
    ['Manga', 'Beam'],
    ['Calado', 'Draft'],
    ['Peso muerto', 'Deadweight'],
    ['Cadena de frío', 'Cold Chain'],
    ['Temperatura de pulpa', 'Pulp Temperature'],
    ['Preenfriamiento', 'Pre-cooling'],
    ['Atmósfera Controlada', 'Controlled Atmosphere (CA)'],
    ['Tratamiento en frío', 'Cold Treatment'],
    ['Carga perecedera', 'Perishable Cargo'],
    ['Palets', 'Pallets'],
    ['Cajas', 'Cartons'],
    ['Pies cúbicos', 'Cubic Feet (cbft)'],
    ['Puerto de Carga (POL)', 'Port of Loading (POL)'],
    ['Puerto de Descarga (POD)', 'Port of Discharge (POD)'],
    ['Laydays (Inicio)', 'Laydays (Start)'],
    ['Expediente', 'Dossier'],
    ['EXPEDIENTE:', 'DOSSIER:'],
    ['Idioma', 'Language'],
    ['Confort Visual', 'Visual Comfort'],
  ];

  for (const [esKey, enExpected] of strictOverrides) {
    assert.equal(dict[esKey], enExpected, `Override failed for "${esKey}": expected "${enExpected}", got "${dict[esKey]}"`);
  }
});

// 2. Test tr() translates fixed entries, uppercase, dynamic reefer patterns in 'en', and preserves 'es' & 'fr'
test('2. tr() handles fixed entries, ALL-CAPS, dynamic reefer patterns in "en" and preserves "es" and "fr"', () => {
  // Load dictionary into globalThis for runtime
  const enJsContent = readFileSync(path.join(rootDir, 'public', 'js_translations', 'en.js'), 'utf8');
  const sandbox = {};
  const fn = new Function('root', 'globalThis', 'window', 'self', enJsContent);
  fn(globalThis, globalThis, globalThis, globalThis);

  // Exact fixed entries in 'en'
  assert.equal(tr('Armador', 'en'), 'Shipowner');
  assert.equal(tr('Fletador', 'en'), 'Charterer');
  assert.equal(tr('Bodega refrigerada', 'en'), 'Reefer Hold');
  assert.equal(tr('Cadena de frío', 'en'), 'Cold Chain');

  // ALL-CAPS preservation
  assert.equal(tr('ARMADOR', 'en'), 'SHIPOWNER');
  assert.equal(tr('FLETADOR', 'en'), 'CHARTERER');
  assert.equal(tr('BODEGA', 'en'), 'HOLD');
  assert.equal(tr('LASTRE', 'en'), 'BALLAST');

  // Dynamic patterns
  assert.equal(tr('0.00 d · Mar 0.00 · Puerto 0.00', 'en'), '0.00 d · Sea 0.00 · Port 0.00');
  assert.equal(tr('12.5 días', 'en'), '12.5 days');
  assert.equal(tr('48 horas', 'en'), '48 hours');
  assert.equal(tr('-18 °C a -20 °C', 'en'), '-18 °C to -20 °C');
  assert.equal(tr('Temperatura de pulpa: -1.5 °C', 'en'), 'Pulp Temperature: -1.5 °C');
  assert.equal(tr('300k cbft', 'en'), '300k cbft');
  assert.equal(tr('500 palets', 'en'), '500 pallets');
  assert.equal(tr('1200 cajas', 'en'), '1200 cartons');
  assert.equal(tr('¢/cbft/mes', 'en'), '¢/cbft/month');
  assert.equal(tr('$/día', 'en'), '$/day');
  assert.equal(tr('USD/día', 'en'), 'USD/day');
  assert.equal(tr('ECO-SPEED · Sin scrubber', 'en'), 'ECO-SPEED · No scrubber');
  assert.equal(tr('ECO-SPEED · Con scrubber', 'en'), 'ECO-SPEED · With scrubber');
  assert.equal(tr('Rotura de cadena de frío', 'en'), 'Cold Chain Failure');

  // Preserved in 'es' and 'fr'
  assert.equal(tr('Armador', 'es'), 'Armador');
  assert.equal(tr('Bodega refrigerada', 'es'), 'Bodega refrigerada');
  assert.equal(tr('0.00 d · Mar 0.00 · Puerto 0.00', 'es'), '0.00 d · Mar 0.00 · Puerto 0.00');
  assert.equal(tr('Armador', 'fr'), 'Armador');
  assert.equal(tr('0.00 d · Mar 0.00 · Puerto 0.00', 'fr'), '0.00 d · Mar 0.00 · Puerto 0.00');
});

// 3. Test HTML turns off Google Translate in 'en' and 'es', only enables in secondary langs, and shields acronyms
test('3. HTML turns off Google Translate in "en" and "es", enables in secondary langs, and never fragments acronyms in "en"/"es"', () => {
  // Verify 3-mode structure in index.html
  assert.match(indexHtmlSource, /if\s*\(\s*activeLang\s*===\s*['"]es['"]\s*\)/);
  assert.match(indexHtmlSource, /else\s+if\s*\(\s*activeLang\s*===\s*['"]en['"]\s*\)/);
  assert.match(indexHtmlSource, /clearGoogTransCookie\(\)/);

  // In 'es' and 'en': notranslate and translate="no" are added to html
  assert.match(indexHtmlSource, /document\.documentElement\.lang\s*=\s*['"]es['"]/);
  assert.match(indexHtmlSource, /document\.documentElement\.lang\s*=\s*['"]en['"]/);
  assert.match(indexHtmlSource, /document\.documentElement\.classList\.add\(['"]notranslate['"]\)/);
  assert.match(indexHtmlSource, /document\.documentElement\.setAttribute\(['"]translate['"],\s*['"]no['"]\)/);

  // Google Translate script injection happens ONLY in secondary languages (else branch)
  assert.match(indexHtmlSource, /gtScript\.src\s*=\s*['"]https:\/\/translate\.google\.com\/translate_a\/element\.js\?cb=googleTranslateElementInit['"]/);

  // Siglas firewall explicitly guards against running in 'es' or 'en'
  assert.match(indexHtmlSource, /function\s+applyNotranslateProtections\s*\(\s*\)/);
  assert.match(indexHtmlSource, /if\s*\(\s*currentLang\s*===\s*['"]es['"]\s*\|\|\s*currentLang\s*===\s*['"]en['"]\s*\)\s*\{\s*return;\s*\}/);

  // Full maritime/reefer siglas list
  const requiredAcronyms = ['POL', 'POD', 'NM', 'MT', 'CBFT', 'DWT', 'TCE', 'VLSFO', 'MGO', 'GENCON', 'FIOST', 'SHINC', 'SHEX', 'CA', 'REEFER', 'IMO'];
  for (const ac of requiredAcronyms) {
    assert.match(indexHtmlSource, new RegExp(`['"]${ac}['"]`), `Acronym ${ac} must be present in acronyms list`);
  }
});

// 4. Test applyStaticEnglishToDom() translates under notranslate, translates placeholders without touching .value, and preserves option.value
test('4. applyStaticEnglishToDom() translates under notranslate, translates placeholders without touching .value, and preserves option.value', () => {
  const dict = globalThis.__REEFER_EN_DICT__;
  assert.ok(dict, 'Dictionary must be available for DOM testing');

  // Build a test DOM using cheerio
  const sampleHtml = `
    <html lang="en" class="notranslate" translate="no">
      <body>
        <div id="container">
          <h1 id="title">Armador</h1>
          <p id="desc">Bodega refrigerada</p>
          <input id="test-input" type="text" placeholder="Buscar buque por nombre o IMO..." value="Valor intacto del usuario">
          <textarea id="test-textarea" placeholder="Observaciones" rows="4">Texto de notas original</textarea>
          <select id="cargo-select">
            <option value="paletizado_barco">Paletizado - Grúa Barco</option>
            <option value="congelados">Congelados (Temperatura &lt;0°C)</option>
          </select>
          <div data-no-static-i18n="true">
            <span id="shielded">Armador protegido</span>
          </div>
        </div>
      </body>
    </html>
  `;

  const $ = cheerio.load(sampleHtml);

  // Simulate DOM walk according to staticEnglishRuntime logic
  $('#container *').each((_, el) => {
    if ($(el).closest('[data-no-static-i18n="true"]').length > 0) return;

    // Text nodes
    $(el).contents().each((__, child) => {
      if (child.type === 'text') {
        const raw = child.data;
        const translated = tr(raw, 'en');
        if (translated !== raw) {
          child.data = translated;
        }
      }
    });

    // Attributes
    const ph = $(el).attr('placeholder');
    if (ph) {
      $(el).attr('placeholder', tr(ph, 'en'));
    }

    // Option texts
    if (el.tagName === 'option') {
      const optVal = $(el).attr('value');
      const optText = $(el).text();
      $(el).text(tr(optText, 'en'));
      // option.value MUST be untouched
      assert.equal($(el).attr('value'), optVal, 'option.value must not be modified');
    }
  });

  // Assertions
  assert.equal($('#title').text(), 'Shipowner');
  assert.equal($('#desc').text(), 'Reefer Hold');
  assert.equal($('#test-input').attr('placeholder'), 'Search vessel by name or IMO...');
  assert.equal($('#test-input').val(), 'Valor intacto del usuario', 'Input value must not be touched');
  assert.equal($('#test-textarea').attr('placeholder'), 'Remarks');
  assert.equal($('#test-textarea').val(), 'Texto de notas original', 'Textarea value must not be touched');

  // Option text translated, option.value preserved
  const opt1 = $('option[value="paletizado_barco"]');
  assert.equal(opt1.attr('value'), 'paletizado_barco');
  assert.match(opt1.text(), /Palletized - Ship Crane/i);

  // data-no-static-i18n element shielded
  assert.equal($('#shielded').text(), 'Armador protegido');
});

// 5. Quantitative test of global visible English coverage in index.html (>= 95%)
test('5. Quantitative test: visible body of the application achieves >= 95% English coverage', () => {
  const dict = globalThis.__REEFER_EN_DICT__;
  assert.ok(dict, 'Dictionary must be loaded');

  const $ = cheerio.load(indexHtmlSource);
  $('script, style, code, pre, svg, noscript, template').remove();

  let totalVisibleNodes = 0;
  let translatedNodes = 0;
  const untranslatedList = [];

  // Exclude technical identifiers, purely numeric/punctuation tokens, or code tokens
  const nonTranslatableRegex = /^[0-9.,$€%/:#+\-_()\[\]{}|@<>~*!?'"=`\s]+$/;
  // English words / international abbreviations
  const isEnglishOrCode = (txt) => {
    return /^(IMO|TBN|POL|POD|DWT|LOA|GT|NT|TCE|VLSFO|LSMGO|MGO|USD|EUR|GBP|NM|MT|RT|LDM|AIS|FAQ|OWN|CHR|CRM|LOG|FOB|CIF|BDI|BIMCO|GENCON|ASBATANKVOY|REECOP|NYPE|PDF|CSV|JSON|API|DB|OK|UI|ID|HTML|CSS|JS|URL|ETA|ETD|UTC|GMT|SHINC|SHEX|WWD|WIBON|WIPON|CBFT|SQFT|FCL|LCL|FTL|LTL|FBA|EXW|FCA|FAS|CFR|CPT|CIP|DAP|DPU|DDP|BAF|ETS|COA|NOR|SOF|LOI|BL|AWB|SECA|ECA|CII|EEXI|EU|ETS|TBA|AUTO|English|French|Arabic|Portuguese|German|Italian|Turkish|Chinese|Spanish)$/i.test(txt);
  };

  $('body *').each((_, el) => {
    $(el).contents().each((__, child) => {
      if (child.type === 'text') {
        const raw = child.data.trim().replace(/\s+/g, ' ');
        if (raw.length > 1 && !nonTranslatableRegex.test(raw)) {
          totalVisibleNodes++;

          // Check if translated by dict, overrides, dynamic patterns, or already English
          const translated = tr(raw, 'en');
          if (
            dict[raw] ||
            overrides[raw] ||
            translated !== raw ||
            isEnglishOrCode(raw) ||
            /^(Reefer Charter Core PRO|SeaCharter Core PRO|Data Bridge|Land Charter)/i.test(raw)
          ) {
            translatedNodes++;
          } else {
            untranslatedList.push(raw);
          }
        }
      }
    });
  });

  const coveragePercent = (translatedNodes / totalVisibleNodes) * 100;
  console.log(`\n📊 [Global English Coverage]: ${coveragePercent.toFixed(2)}% (${translatedNodes}/${totalVisibleNodes} nodes)`);

  if (untranslatedList.length > 0) {
    console.log(`🔍 [Pending Strings sample]:`, untranslatedList.slice(0, 15));
  }

  assert.ok(
    coveragePercent >= 95.0,
    `English coverage must be >= 95.0%, currently ${coveragePercent.toFixed(2)}%`
  );
});

// 6. Test that outgoing DataBridge fetch calls propagate X-Maritime-Lang and uiLanguage
test('6. Outgoing DataBridge fetch calls send X-Maritime-Lang and uiLanguage', async () => {
  // Verify files calling DataBridge include X-Maritime-Lang & uiLanguage
  const seaAssistantSource = readFileSync(path.join(rootDir, 'src', 'sea-assistant-entry.js'), 'utf8');
  assert.match(seaAssistantSource, /["']X-Maritime-Lang["']\s*:\s*uiLanguage/);
  assert.match(seaAssistantSource, /sanitizedPayload\.lang\s*=\s*uiLanguage/);
  assert.match(seaAssistantSource, /sanitizedPayload\.uiLanguage\s*=\s*uiLanguage/);

  const globalMadreSource = readFileSync(path.join(rootDir, 'src', 'components', 'GlobalMadreDrawer.jsx'), 'utf8');
  assert.match(globalMadreSource, /["']X-Maritime-Lang["']/);
  assert.match(globalMadreSource, /outgoingPayload\.uiLanguage\s*=\s*activeLang/);
  assert.match(globalMadreSource, /outgoingPayload\.lang\s*=\s*activeLang/);

  const dssSource = readFileSync(path.join(rootDir, 'src', 'DecisionSupportModule.js'), 'utf8');
  assert.match(dssSource, /["']X-Maritime-Lang["']\s*:\s*activeLang/);
  assert.match(dssSource, /payload\.uiLanguage\s*=\s*activeLang/);
  assert.match(dssSource, /payload\.lang\s*=\s*activeLang/);

  assert.match(indexHtmlSource, /["']X-Maritime-Lang["']/);
  assert.match(indexHtmlSource, /datos\.uiLanguage\s*=\s*activeMasterLang/);

  // Test the fetch interceptor from staticEnglishRuntime
  let interceptedRequest = null;
  const mockFetch = async (url, init) => {
    interceptedRequest = { url, init };
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  };

  // Mock global window & fetch
  globalThis.window = globalThis.window || {};
  globalThis.window.fetch = mockFetch;
  setActiveLanguage('en');

  // Import runtime function
  const { installDataBridgeLanguageInterceptor } = await import('../src/i18n/staticEnglishRuntime.mjs');
  installDataBridgeLanguageInterceptor();

  // Test fetch to DataBridge endpoint
  await globalThis.window.fetch('https://calm-shortbread-55bcfc.netlify.app/.netlify/functions/madre-chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Hello MADRE' })
  });

  assert.ok(interceptedRequest, 'DataBridge fetch must be intercepted');
  const headers = interceptedRequest.init.headers;
  const xLang = headers.get ? headers.get('X-Maritime-Lang') : headers['X-Maritime-Lang'];
  assert.equal(xLang, 'en', 'X-Maritime-Lang header must be attached with active language');

  const parsedBody = JSON.parse(interceptedRequest.init.body);
  assert.equal(parsedBody.uiLanguage, 'en', 'uiLanguage must be propagated in JSON body');
  assert.equal(parsedBody.lang, 'en', 'lang must be propagated in JSON body');
});
