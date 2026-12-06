import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { GoogleGenerativeAI } from '@google/generative-ai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const OVERRIDES_PATH = path.join(rootDir, 'src', 'i18n', 'en-overrides.json');
const DICT_PATH = path.join(rootDir, 'src', 'i18n', 'en-dict.json');
const PUBLIC_EN_JS = path.join(rootDir, 'public', 'js_translations', 'en.js');
const DIST_EN_JS = path.join(rootDir, 'dist', 'js_translations', 'en.js');

const isBuildOnly = process.argv.includes('--build');

function normalizeKey(str) {
  return String(str || '')
    .trim()
    .replace(/\s+/g, ' ');
}

// 1. Extract existing translations from UI_TRANSLATIONS in index.html
function extractExistingUiTranslations() {
  const indexHtmlPath = path.join(rootDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) return {};
  const content = fs.readFileSync(indexHtmlPath, 'utf8');
  const match = content.match(/const UI_TRANSLATIONS = (\{[\s\S]*?\n\s*\});/);
  if (!match) return {};
  try {
    const fn = new Function('return ' + match[1]);
    const obj = fn();
    const result = {};
    for (const [key, val] of Object.entries(obj)) {
      if (val && typeof val === 'object') {
        if (val.en) result[key] = val.en;
      } else if (typeof val === 'string') {
        result[key] = val;
      }
    }
    return result;
  } catch (err) {
    console.warn('[sync-i18n] Could not parse UI_TRANSLATIONS:', err.message);
    return {};
  }
}

// 2. Scan HTML files and src code for visible texts and attributes
function scanTexts() {
  const texts = new Set();

  function scanHtmlFile(filePath) {
    if (!fs.existsSync(filePath)) return;
    const html = fs.readFileSync(filePath, 'utf8');
    const $ = cheerio.load(html);
    $('script, style, code, pre, svg, noscript, template').remove();

    $('*').each((_, el) => {
      // Text nodes
      $(el).contents().each((__, child) => {
        if (child.type === 'text') {
          const val = normalizeKey(child.data);
          if (val.length > 1 && !/^[0-9.,$€%/:#+\-_()]+$/.test(val)) {
            texts.add(val);
          }
        }
      });
      // Attributes
      for (const attr of ['placeholder', 'title', 'aria-label']) {
        const aVal = $(el).attr(attr);
        if (aVal && aVal.trim().length > 1) {
          texts.add(normalizeKey(aVal));
        }
      }
      // data-i18n
      const d18n = $(el).attr('data-i18n');
      if (d18n && d18n.trim()) texts.add(normalizeKey(d18n));
      const d18nTitle = $(el).attr('data-i18n-title');
      if (d18nTitle && d18nTitle.trim()) texts.add(normalizeKey(d18nTitle));
      const d18nPh = $(el).attr('data-i18n-placeholder');
      if (d18nPh && d18nPh.trim()) texts.add(normalizeKey(d18nPh));
    });
  }

  scanHtmlFile(path.join(rootDir, 'index.html'));
  scanHtmlFile(path.join(rootDir, 'decisiones.html'));
  scanHtmlFile(path.join(rootDir, 'ais.html'));
  scanHtmlFile(path.join(rootDir, 'public', 'databridge.html'));

  // Also scan src files for Spanish strings in JSX/TSX
  function scanDir(dir) {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        scanDir(fullPath);
      } else if (/\.(jsx|tsx|html)$/.test(ent.name)) {
        try {
          const code = fs.readFileSync(fullPath, 'utf8');
          // Match text inside tags >Text<
          const tagMatches = code.matchAll(/>([^<>{}\n]+)</g);
          for (const m of tagMatches) {
            const val = normalizeKey(m[1]);
            if (val.length > 2 && /[a-záéíóúñA-ZÁÉÍÓÚÑ]/.test(val) && !/^[0-9.,$€%/:#+\-_()]+$/.test(val)) {
              texts.add(val);
            }
          }
          // Match placeholder="..." title="..."
          const attrMatches = code.matchAll(/(?:placeholder|title|aria-label)=["']([^"']+)["']/g);
          for (const m of attrMatches) {
            const val = normalizeKey(m[1]);
            if (val.length > 2 && /[a-záéíóúñA-ZÁÉÍÓÚÑ]/.test(val)) {
              texts.add(val);
            }
          }
        } catch (e) {}
      }
    }
  }

  scanDir(path.join(rootDir, 'src'));
  return texts;
}

// 3. Built-in comprehensive maritime & shipping dictionary for offline deterministic fallback
const MARITIME_BASE_DICT = {
  // Navigation & Geography
  "Input geográfico": "Geographic Input",
  "Puerto previo (Lastre)": "Previous Port (Ballast)",
  "Puerto previo (lastre)": "Previous Port (Ballast)",
  "Puerto Previo (Lastre)": "Previous Port (Ballast)",
  "Puerto de carga (POL)": "Port of Loading (POL)",
  "Puerto de Carga (POL)": "Port of Loading (POL)",
  "Puerto de descarga (POD)": "Port of Discharge (POD)",
  "Puerto de Descarga (POD)": "Port of Discharge (POD)",
  "Port Info": "Port Info",
  "Distancia Lastre (NM)": "Ballast Distance (NM)",
  "Distancia Carga (NM)": "Laden Distance (NM)",
  "Total Millas (NM)": "Total Distance (NM)",
  "Velocidad Lastre (kn)": "Ballast Speed (kn)",
  "Velocidad Carga (kn)": "Laden Speed (kn)",
  "Días Mar (Lastre)": "Sea Days (Ballast)",
  "Días Mar (Carga)": "Sea Days (Laden)",
  "Total Días Mar": "Total Sea Days",
  "Días Puerto (POL)": "Port Days (POL)",
  "Días Puerto (POD)": "Port Days (POD)",
  "Total Días Puerto": "Total Port Days",
  "Duración Total Viaje": "Total Voyage Duration",
  "Canal de Panamá": "Panama Canal",
  "Canal de Suez": "Suez Canal",
  "Estrecho de Malaca": "Strait of Malacca",
  "Cálculo de Rutas": "Route Calculation",
  "Calcular Derrota": "Calculate Route",
  "Recalcular": "Recalculate",
  "Limpiar": "Clear",

  // Cargo & Reefer specifics
  "Cantidad de Palets": "Pallet Quantity",
  "Temperatura Objetivo °C": "Target Temperature °C",
  "Temperatura de Consigna": "Set-point Temperature",
  "Rango de Temperatura": "Temperature Range",
  "Atmósfera Controlada": "Controlled Atmosphere (CA)",
  "Tratamiento en Frío": "Cold Treatment",
  "Preenfriamiento": "Pre-cooling",
  "Carga perecedera": "Perishable Cargo",
  "Frutas Frescas (Temperatura >0°C)": "Fresh Fruit (Temperature >0°C)",
  "Congelados (Temperatura <0°C)": "Frozen (Temperature <0°C)",
  "Carne Congelada": "Frozen Meat",
  "Pescado Congelado": "Frozen Fish",
  "Plátanos / Bananas": "Bananas",
  "Cítricos": "Citrus Fruit",
  "Uvas de Mesa": "Table Grapes",
  "Manzanas / Peras": "Apples / Pears",
  "Paletizado - Grúa Barco": "Palletized - Ship Crane",
  "Paletizado - Grúa Portuaria": "Palletized - Shore Crane",
  "Paletizado (1.5 MT)": "Palletized (1.5 MT)",
  "Carga Refrigerada": "Refrigerated Cargo",
  "Capacidad Frigorífica": "Refrigeration Capacity",
  "Consumo Planta Frío": "Reefer Plant Consumption",
  "Consumo Generadores Reefer": "Reefer Generator Consumption",
  "Pérdida por rotura de cadena de frío": "Cold chain failure loss",
  "Sensor de Temperatura": "Temperature Sensor",
  "Sonda de Pulpa": "Pulp Probe",

  // Vessel specs
  "Buque": "Vessel",
  "Nombre del Buque": "Vessel Name",
  "Nombre del buque": "Vessel Name",
  "Tipo de Buque": "Vessel Type",
  "Tipo de buque": "Vessel Type",
  "Año Construcción": "Built Year",
  "Año de Construcción": "Year of Build",
  "Bandera": "Flag",
  "Sociedad de Clasificación": "Classification Society",
  "Sociedad clasificadora": "Classification Society",
  "Eslora (LOA)": "Length Overall (LOA)",
  "Manga": "Beam",
  "Calado": "Draft",
  "Calado Máximo": "Maximum Draft",
  "Puntal": "Depth",
  "Arqueo Bruto (GT)": "Gross Tonnage (GT)",
  "Arqueo Neto (NT)": "Net Tonnage (NT)",
  "Peso Muerto (DWT)": "Deadweight (DWT)",
  "Capacidad Cúbica (cbft)": "Cubic Capacity (cbft)",
  "Capacidad Bodegas": "Holds Capacity",
  "Número de Bodegas": "Number of Holds",
  "Número de Escotillas": "Number of Hatches",
  "Grúas / Equipos de Carga": "Cranes / Cargo Gear",
  "Sin Grúas (Gearless)": "Gearless",
  "Con Grúas (Geared)": "Geared",

  // Bunker & Costs
  "Precio VLSFO ($/MT)": "VLSFO Price ($/MT)",
  "Precio LSMGO ($/MT)": "LSMGO Price ($/MT)",
  "Precio MGO ($/MT)": "MGO Price ($/MT)",
  "Consumo Mar VLSFO (t/d)": "Sea VLSFO Consumption (t/d)",
  "Consumo Mar MGO (t/d)": "Sea MGO Consumption (t/d)",
  "Consumo Puerto VLSFO (t/d)": "Port VLSFO Consumption (t/d)",
  "Consumo Puerto MGO (t/d)": "Port MGO Consumption (t/d)",
  "Coste Total Búnker": "Total Bunker Cost",
  "Gastos Portuarios (PDA)": "Port Disbursements (PDA)",
  "Gastos de Canal": "Canal Tolls",
  "Gastos Extras / Varios": "Extra / Misc Costs",
  "Comisiones de Fletamento": "Chartering Commissions",
  "Comisión Fletador (%)": "Charterer Commission (%)",
  "Comisión Broker (%)": "Broker Commission (%)",
  "Coste Total del Viaje": "Total Voyage Cost",

  // Commercial & TCE
  "TCE Neto ($/día)": "Net TCE ($/day)",
  "TCE Bruto ($/día)": "Gross TCE ($/day)",
  "TCE Estimado": "Estimated TCE",
  "TCE Objetivo": "Target TCE",
  "Flete Unitario ($/MT)": "Freight Rate ($/MT)",
  "Flete por Palet ($/palet)": "Freight per Pallet ($/pallet)",
  "Flete por cbft ($/cbft)": "Freight per cbft ($/cbft)",
  "Flete Total": "Total Freight",
  "Break-Even ($/MT)": "Break-Even ($/MT)",
  "Break-Even Flete": "Freight Break-Even",
  "Margen Neto": "Net Margin",
  "Margen Bruto": "Gross Margin",
  "Sensibilidad de Flete": "Freight Sensitivity",
  "Análisis de Sensibilidad": "Sensitivity Analysis",
  "Demoras ($/día)": "Demurrage ($/day)",
  "Despacho ($/día)": "Despatch ($/day)",
  "Ritmo de Carga (MT/día)": "Loading Rate (MT/day)",
  "Ritmo de Descarga (MT/día)": "Discharge Rate (MT/day)",
  "Términos de Carga": "Loading Terms",
  "Términos de Descarga": "Discharge Terms",

  // Contracts & Clauses
  "Póliza de Fletamento": "Charter Party",
  "Editor GENCON": "GENCON Editor",
  "Editor ASBATANKVOY": "ASBATANKVOY Editor",
  "Editor NYPE": "NYPE Editor",
  "Cláusulas Especiales": "Rider Clauses",
  "Condiciones Principales": "Main Terms",
  "Resumen de Operación": "Operation Summary",
  "Matriz de Riesgo": "Risk Matrix",
  "Auditoría Legal": "Legal Audit",
  "Auditoría IA": "AI Audit",
  "Informe Master": "Master Report",
  "Generar Informe Master": "Generate Master Report",
  "Descargar PDF": "Download PDF",
  "Copiar al Portapapeles": "Copy to Clipboard",
  "Guardar en Base de Datos": "Save to Database",
  "Cargar Cotización": "Load Quote",
  "Nueva Cotización": "New Quote",
  "Historial de Cotizaciones": "Quote History",

  // Common UI words
  "Guardar": "Save",
  "Cancelar": "Cancel",
  "Cerrar": "Close",
  "Buscar": "Search",
  "Filtrar": "Filter",
  "Editar": "Edit",
  "Eliminar": "Delete",
  "Actualizar": "Update",
  "Exportar": "Export",
  "Importar": "Import",
  "Aceptar": "Accept",
  "Confirmar": "Confirm",
  "Volver": "Back",
  "Siguiente": "Next",
  "Anterior": "Previous",
  "Inicio": "Home",
  "Configuración": "Settings",
  "Ayuda": "Help",
  "Estado": "Status",
  "Detalles": "Details",
  "Fecha": "Date",
  "Hora": "Time",
  "Usuario": "User",
  "Total": "Total",
  "Subtotal": "Subtotal",
  "Notas": "Notes",
  "Observaciones": "Remarks",
  "Descripción": "Description",
  "Resultado": "Result",
  "Resultados": "Results",
  "Cargando...": "Loading...",
  "Procesando...": "Processing...",
  "Por favor espere...": "Please wait...",
  "Operación completada con éxito": "Operation completed successfully",
  "Error en la operación": "Error in operation",
  "No hay datos disponibles": "No data available"
};

// Batch translate with Gemini if API key available
async function translateWithGemini(missingKeys, apiKey) {
  if (!apiKey || missingKeys.length === 0) return {};
  const modelName = process.env.GEMINI_I18N_MODEL || 'gemini-2.5-flash';
  console.log(`[sync-i18n] Translating ${missingKeys.length} strings using Gemini (${modelName})...`);

  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: modelName,
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json'
    }
  });

  const translations = {};
  const batchSize = 40;

  for (let i = 0; i < missingKeys.length; i += batchSize) {
    const batch = missingKeys.slice(i, i + batchSize);
    const prompt = `You are a specialized maritime translator for conventional reefer shipping and BIMCO Charter Parties (GENCON, REECOP, NYPE).
Translate the following Spanish UI strings into English for a maritime reefer voyage estimator software.
Rules:
- Strictly use maritime shipping standards: Armador -> Shipowner, Cargador/Fletador -> Charterer, Buque frigorífico -> Reefer Vessel, Bodega -> Hold, Entrepunte -> Tweendeck, Cubierta -> Deck, Plancha -> Laytime, Demoras -> Demurrage, Despacho -> Despatch, Flete -> Freight, Lastre -> Ballast, Manga -> Beam, Calado -> Draft, Peso muerto -> Deadweight, Cadena de frío -> Cold Chain, Temperatura de pulpa -> Pulp Temperature, Preenfriamiento -> Pre-cooling, Atmósfera Controlada -> Controlled Atmosphere (CA), Tratamiento en frío -> Cold Treatment, Carga perecedera -> Perishable Cargo, Palets -> Pallets, Cajas -> Cartons, Pies cúbicos -> Cubic Feet (cbft), Puerto de Carga -> Port of Loading, Puerto de Descarga -> Port of Discharge, Expediente -> Dossier, Idioma -> Language, Confort Visual -> Visual Comfort.
- Do NOT translate English acronyms (POL, POD, DWT, LOA, GT, NT, TCE, VLSFO, LSMGO, MGO, IMO, AIS).
- Return a strict JSON object mapping the exact original Spanish string as the key to its English translation as the value.

Strings to translate:
${JSON.stringify(batch, null, 2)}`;

    try {
      const res = await model.generateContent(prompt);
      const text = res.response.text();
      const parsed = JSON.parse(text);
      for (const [k, v] of Object.entries(parsed)) {
        if (v && typeof v === 'string') {
          translations[k] = v;
        }
      }
      console.log(`[sync-i18n] Batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(missingKeys.length / batchSize)} translated (${Object.keys(parsed).length} keys)`);
    } catch (err) {
      console.warn(`[sync-i18n] Error translating batch ${i}-${i + batchSize}:`, err.message);
    }
  }

  return translations;
}

export async function buildEnglishTranslations() {
  console.log('[sync-i18n] Starting sync of English translations...');

  // 1. Load Overrides
  let overrides = {};
  if (fs.existsSync(OVERRIDES_PATH)) {
    try {
      overrides = JSON.parse(fs.readFileSync(OVERRIDES_PATH, 'utf8'));
      console.log(`[sync-i18n] Loaded ${Object.keys(overrides).length} overrides from en-overrides.json`);
    } catch (e) {
      console.error('[sync-i18n] Error loading overrides:', e.message);
    }
  }

  // 2. Load Existing Dictionary
  let existingDict = {};
  if (fs.existsSync(DICT_PATH)) {
    try {
      existingDict = JSON.parse(fs.readFileSync(DICT_PATH, 'utf8'));
      console.log(`[sync-i18n] Loaded ${Object.keys(existingDict).length} keys from existing en-dict.json`);
    } catch (e) {
      console.error('[sync-i18n] Error loading en-dict.json:', e.message);
    }
  }

  // 3. Extract UI_TRANSLATIONS from index.html
  const uiTranslations = extractExistingUiTranslations();
  console.log(`[sync-i18n] Extracted ${Object.keys(uiTranslations).length} keys from index.html UI_TRANSLATIONS`);

  // 4. Scan files for all visible strings
  const scannedStrings = scanTexts();
  console.log(`[sync-i18n] Scanned ${scannedStrings.size} unique strings from HTML & source files`);

  // 5. Merge existing sources into working dictionary
  const workingDict = {
    ...MARITIME_BASE_DICT,
    ...uiTranslations,
    ...existingDict,
  };

  // Find missing strings
  const missingKeys = [];
  for (const str of scannedStrings) {
    if (!workingDict[str] && !overrides[str]) {
      // Check if it's pure numbers, dates or symbols
      if (/^[0-9.,$€%/:#+\-_\s()]+$/.test(str)) continue;
      // Check if already in English (heuristic: no Spanish accented characters, or already matched)
      missingKeys.push(str);
    }
  }

  console.log(`[sync-i18n] Total missing strings to translate: ${missingKeys.length}`);

  // 6. Translate missing keys with Gemini if available and not --build
  const apiKey = process.env.GEMINI_API_KEY;
  if (!isBuildOnly && apiKey && missingKeys.length > 0) {
    const aiTranslations = await translateWithGemini(missingKeys, apiKey);
    for (const [k, v] of Object.entries(aiTranslations)) {
      workingDict[k] = v;
    }
  }

  // 7. Apply Overrides (Overrides ALWAYS take strict precedence!)
  for (const [k, v] of Object.entries(overrides)) {
    workingDict[k] = v;
  }

  // 8. Sort keys alphabetically for deterministic output
  const sortedDict = {};
  const sortedKeys = Object.keys(workingDict).sort((a, b) => a.localeCompare(b, 'es'));
  for (const k of sortedKeys) {
    if (k && workingDict[k]) {
      sortedDict[k] = workingDict[k];
    }
  }

  // 9. Save en-dict.json
  fs.mkdirSync(path.dirname(DICT_PATH), { recursive: true });
  fs.writeFileSync(DICT_PATH, JSON.stringify(sortedDict, null, 2), 'utf8');
  console.log(`[sync-i18n] Saved ${Object.keys(sortedDict).length} keys to ${DICT_PATH}`);

  // 10. Compile public/js_translations/en.js
  fs.mkdirSync(path.dirname(PUBLIC_EN_JS), { recursive: true });
  const jsContent = `/* Reefer Charter Core PRO - Precompiled Static English Dictionary */
(function (root, factory) {
  if (typeof define === 'function' && define.amd) {
    define([], factory);
  } else if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    var dict = factory();
    root.__REEFER_EN_DICT__ = dict;
    root.__SEACHARTER_EN_DICT__ = dict;
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this, function () {
  return ${JSON.stringify(sortedDict, null, 2)};
});
`;

  fs.writeFileSync(PUBLIC_EN_JS, jsContent, 'utf8');
  console.log(`[sync-i18n] Compiled ${Object.keys(sortedDict).length} keys to ${PUBLIC_EN_JS}`);

  // Also sync to dist if dist exists
  if (fs.existsSync(path.resolve(rootDir, 'dist'))) {
    fs.mkdirSync(path.dirname(DIST_EN_JS), { recursive: true });
    fs.writeFileSync(DIST_EN_JS, jsContent, 'utf8');
    console.log(`[sync-i18n] Synchronized to ${DIST_EN_JS}`);
  }

  return sortedDict;
}

// Execute if run directly
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  buildEnglishTranslations()
    .then(dict => {
      console.log(`✅ [sync-i18n] Complete. Dictionary contains ${Object.keys(dict).length} compiled keys.`);
      process.exit(0);
    })
    .catch(err => {
      console.error('❌ [sync-i18n] Failed:', err);
      process.exit(1);
    });
}
