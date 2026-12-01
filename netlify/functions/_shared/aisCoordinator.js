import { getStore } from "@netlify/blobs";
import { getDatabase } from "netlify-database-client";
import { enrichDatalasticRadarVessels } from "./radar-enrichment.mjs";

// PR Trigger: Telemetry, cache, and budget table verified - 2026-08-14.
const DATALASTIC_BASE_URL = "https://api.datalastic.com/api/v0";
const TRACKING_TTL_MS = 5 * 60 * 1000;
const RADAR_TTL_MS = 10 * 60 * 1000;
const RADAR_SOFT_STALE_WINDOW_MS = 5 * 60 * 1000;
const PARTICULARS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TRACKING_STALE_TTL_MS = 24 * 60 * 60 * 1000;
const RADAR_STALE_TTL_MS = 60 * 60 * 1000;
const PARTICULARS_STALE_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const DEFAULT_RADAR_RADIUS_NM = 10;
const MAX_RADAR_RADIUS_NM = 50;
const DEFAULT_MONTHLY_BUDGET = 1000;
const RADAR_COORDINATE_PRECISION = 3;

const memoryCache = new Map();
const inFlightRequests = new Map();
const consumptionMonitor = {
  startedAt: new Date().toISOString(),
  consumedCredits: 0,
  providerRequests: 0,
  cacheHits: 0,
  staleResponses: 0,
  budgetBlocks: 0,
  lastConsumedAt: null,
};

export class AisCoordinatorError extends Error {
  constructor(code, message, status = 500, details = undefined) {
    super(message);
    this.name = "AisCoordinatorError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function env(name) {
  try {
    if (typeof Netlify !== "undefined" && Netlify && typeof Netlify.env?.get === "function") {
      const val = Netlify.env.get(name);
      if (val !== undefined) return val;
    }
  } catch (_) {}
  try {
    return typeof process !== "undefined" ? process.env?.[name] : undefined;
  } catch (_) {
    return undefined;
  }
}

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function configuredTtl(name, minimum) {
  return Math.max(minimum, positiveInteger(env(name), minimum));
}

function getBudgetLimit() {
  return positiveInteger(
    env("DATALASTIC_MONTHLY_CREDIT_LIMIT") ?? env("DATALASTIC_BUDGET_LIMIT"),
    DEFAULT_MONTHLY_BUDGET,
  );
}

function getPeriodKey(date) {
  return date.toISOString().slice(0, 7);
}

function getConnectionString() {
  return env("DATABASE_URL") ?? env("NETLIFY_DATABASE_URL") ?? env("NETLIFY_DB_URL") ?? env("NEON_DATABASE_URL");
}

function cacheStore() {
  try {
    return getStore({ name: "datalastic-ais-cache", consistency: "strong" });
  } catch {
    return null;
  }
}

function budgetDatabase() {
  const connectionString = getConnectionString();
  if (!connectionString) {
    throw new AisCoordinatorError(
      "AIS_BUDGET_UNAVAILABLE",
      "AIS budget protection is unavailable",
      503,
    );
  }
  return getDatabase({ connectionString });
}

function getDatalasticApiKey() {
  const apiKey = env("DATALASTIC_API_KEY");
  if (!apiKey) {
    throw new AisCoordinatorError("AIS_PROVIDER_NOT_CONFIGURED", "Datalastic is not configured", 503);
  }
  return apiKey;
}

function normalizeImo(value) {
  const imo = String(value ?? "").replace(/\D/g, "");
  if (!/^\d{7}$/.test(imo)) {
    throw new AisCoordinatorError("AIS_INVALID_IMO", "A valid 7-digit IMO is required", 400);
  }
  return imo;
}

function normalizeCoordinate(value, name, minimum, maximum) {
  const coordinate = Number(value);
  if (!Number.isFinite(coordinate) || coordinate < minimum || coordinate > maximum) {
    throw new AisCoordinatorError(
      "AIS_INVALID_COORDINATES",
      `${name} must be between ${minimum} and ${maximum}`,
      400,
    );
  }
  return coordinate;
}

function normalizeRadius(value) {
  const radius = value === undefined || value === null || value === ""
    ? DEFAULT_RADAR_RADIUS_NM
    : Number(value);
  if (!Number.isFinite(radius) || radius <= 0 || radius > MAX_RADAR_RADIUS_NM) {
    throw new AisCoordinatorError(
      "AIS_INVALID_RADIUS",
      `Radar radius must be greater than 0 and no more than ${MAX_RADAR_RADIUS_NM} nautical miles`,
      400,
    );
  }
  return Number(radius.toFixed(2));
}

function finiteNumber(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toOptionalNumber(val) {
  if (val === null || val === undefined || val === "") return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function textValue(...values) {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return null;
}

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizeTelemetry(value) {
  const vessel = asRecord(value);
  return {
    uuid: textValue(vessel.uuid, vessel.id),
    name: textValue(vessel.name, vessel.vessel_name, vessel.ship_name),
    imo: textValue(vessel.imo, vessel.imo_number),
    mmsi: textValue(vessel.mmsi),
    flag: textValue(vessel.country_iso, vessel.flag, vessel.flag_iso),
    vesselType: textValue(vessel.type, vessel.vessel_type, vessel.ship_type),
    latitude: finiteNumber(vessel.lat, vessel.latitude),
    longitude: finiteNumber(vessel.lon, vessel.lng, vessel.longitude),
    speedKnots: finiteNumber(vessel.speed, vessel.sog, vessel.speed_knots),
    courseDegrees: finiteNumber(vessel.course, vessel.cog, vessel.course_degrees),
    headingDegrees: finiteNumber(vessel.heading, vessel.heading_degrees),
    navigationStatus: textValue(vessel.navigation_status, vessel.nav_status, vessel.navigational_status),
    // Calado instantáneo y calado máximo: entradas del motor de disponibilidad
    // operativa (lastre = calado actual / calado máximo). Sin ellos el radar no
    // permite distinguir un buque en lastre de uno comprometido con otra carga.
    draught: finiteNumber(vessel.draught, vessel.draught_average, vessel.draft),
    maxDraught: finiteNumber(vessel.draught_max, vessel.max_draft, vessel.summer_draft),
    destination: textValue(vessel.destination),
    destinationEta: textValue(vessel.eta, vessel.eta_UTC, vessel.eta_utc),
    positionTimestamp: textValue(
      vessel.last_position_UTC,
      vessel.last_position_utc,
      vessel.position_timestamp,
      vessel.timestamp,
    ),
  };
}

function normalizeLivePosition(payload) {
  const root = asRecord(payload);
  const data = asRecord(root.data);
  const vessel = Object.keys(data).length > 0 ? data : root;
  const telemetry = normalizeTelemetry(vessel);
  if (!Number.isFinite(telemetry.latitude) || !Number.isFinite(telemetry.longitude)) {
    throw new AisCoordinatorError(
      "AIS_POSITION_UNAVAILABLE",
      "Datalastic returned no usable live position",
      502,
    );
  }
  return telemetry;
}

function normalizeRadarTraffic(payload) {
  const root = asRecord(payload);
  const data = root.data;
  const candidates = Array.isArray(data)
    ? data
    : Array.isArray(asRecord(data).vessels)
      ? asRecord(data).vessels
      : Array.isArray(root.vessels)
        ? root.vessels
        : [];
  return candidates
    .map(normalizeTelemetry)
    .filter((vessel) => Number.isFinite(vessel.latitude) && Number.isFinite(vessel.longitude));
}

function normalizeVesselParticulars(payload) {
  const root = asRecord(payload);
  const data = asRecord(root.data);
  const vessel = Object.keys(data).length > 0 ? data : root;
  const particulars = {
    imoNumber: textValue(vessel.imo, vessel.imo_number),
    mmsi: textValue(vessel.mmsi),
    vesselName: textValue(vessel.name, vessel.vessel_name, vessel.ship_name),
    dwt: finiteNumber(vessel.deadweight, vessel.dwt),
    latitude: finiteNumber(vessel.lat, vessel.latitude),
    longitude: finiteNumber(vessel.lon, vessel.lng, vessel.longitude),
    vesselType: textValue(vessel.type_specific, vessel.type, vessel.vessel_type, vessel.ship_type),
    draftMeters: finiteNumber(vessel.draught_average, vessel.draught_max, vessel.draft, vessel.draught),
    flag: textValue(vessel.country_iso, vessel.flag_iso, vessel.flag, vessel.country_name),
    callSign: textValue(vessel.call_sign, vessel.callsign),
    yearBuilt: finiteNumber(vessel.year_built, vessel.built_year),
    grossTonnage: finiteNumber(vessel.gross_tonnage, vessel.gt),
    netTonnage: finiteNumber(vessel.net_tonnage, vessel.nt),
    loaMeters: finiteNumber(vessel.length, vessel.length_overall, vessel.loa),
    beamMeters: finiteNumber(vessel.breadth, vessel.beam),
    lastPort: textValue(vessel.last_port, vessel.last_port_name),
    eta: textValue(vessel.eta, vessel.estimated_time_of_arrival),
  };
  if (!particulars.imoNumber) {
    throw new AisCoordinatorError(
      "VESSEL_PARTICULARS_UNAVAILABLE",
      "Datalastic returned no usable vessel particulars",
      502,
    );
  }
  return particulars;
}

function cacheEnvelopeIsValid(envelope) {
  return envelope
    && typeof envelope === "object"
    && Number.isFinite(envelope.storedAt)
    && Number.isFinite(envelope.expiresAt)
    && Number.isFinite(envelope.staleUntil)
    && "value" in envelope;
}

function softStaleUntil(envelope) {
  return Number.isFinite(envelope?.softStaleUntil) ? envelope.softStaleUntil : envelope?.expiresAt;
}

async function readPersistentEnvelope(store, key) {
  if (!store) return null;
  try {
    const envelope = await store.get(key, { type: "json" });
    return cacheEnvelopeIsValid(envelope) ? envelope : null;
  } catch (error) {
    console.warn("[ais-coordinator] Shared cache read unavailable.", error instanceof Error ? error.message : String(error));
    return null;
  }
}

async function writePersistentEnvelope(store, key, envelope) {
  if (!store) return;
  try {
    await store.setJSON(key, envelope);
  } catch (error) {
    console.warn("[ais-coordinator] Shared cache write unavailable.", error instanceof Error ? error.message : String(error));
  }
}

async function readCache(store, key, nowMs, { bypassMemory = false } = {}) {
  if (!bypassMemory) {
    const memoryEnvelope = memoryCache.get(key);
    if (cacheEnvelopeIsValid(memoryEnvelope) && memoryEnvelope.staleUntil > nowMs) {
      return memoryEnvelope;
    }
  }
  memoryCache.delete(key);
  const persistentEnvelope = await readPersistentEnvelope(store, key);
  if (!persistentEnvelope || persistentEnvelope.staleUntil <= nowMs) return null;
  memoryCache.set(key, persistentEnvelope);
  return persistentEnvelope;
}

function responseFromEnvelope(
  envelope,
  nowMs,
  cacheStatus,
  reason = null,
  budget = null,
  formatValue = (value) => ({ data: value }),
) {
  if (cacheStatus === "HIT") consumptionMonitor.cacheHits += 1;
  if (cacheStatus === "STALE") consumptionMonitor.staleResponses += 1;
  return {
    ...formatValue(envelope.value),
    meta: {
      source: "datalastic",
      cacheStatus,
      cacheAgeSeconds: Math.max(0, Math.floor((nowMs - envelope.storedAt) / 1000)),
      fetchedAt: new Date(envelope.storedAt).toISOString(),
      expiresAt: new Date(envelope.expiresAt).toISOString(),
      degraded: cacheStatus === "STALE",
      circuitBreaker: reason,
      budget,
    },
  };
}

function scheduleBackgroundRefresh(promise, scheduleRefresh, cacheKey) {
  const guardedPromise = promise.catch((error) => {
    console.warn(
      "[ais-coordinator] Background cache refresh failed.",
      { cacheKey, error: error instanceof Error ? error.message : String(error) },
    );
  });

  try {
    if (typeof scheduleRefresh === "function") {
      scheduleRefresh(guardedPromise);
      return;
    }
    const context = globalThis.Netlify?.context;
    if (typeof context?.waitUntil === "function") {
      context.waitUntil(guardedPromise);
      return;
    }
  } catch (error) {
    console.warn(
      "[ais-coordinator] Background refresh scheduling unavailable.",
      { cacheKey, error: error instanceof Error ? error.message : String(error) },
    );
  }

  void guardedPromise;
}

async function fetchDatalastic(path, parameters, fetchImpl) {
  const apiKey = getDatalasticApiKey();
  const baseUrl = String(env("DATALASTIC_API_BASE_URL") || DATALASTIC_BASE_URL).replace(/\/+$/, "");
  const url = new URL(`${baseUrl}/${path}`);
  url.searchParams.set("api-key", apiKey);
  for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, String(value));

  let response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new AisCoordinatorError("AIS_PROVIDER_UNAVAILABLE", "Datalastic request failed", 502);
  }

  const payload = await response.json().catch(() => null);
  if (!response.ok || asRecord(payload).meta?.success === false) {
    throw new AisCoordinatorError(
      "AIS_PROVIDER_ERROR",
      "Datalastic rejected the AIS request",
      response.status >= 400 && response.status < 500 ? 502 : 503,
    );
  }
  return payload;
}

function createBudgetGate() {
  return {
    async withRequestLock(cacheKey, operation) {
      const database = budgetDatabase();
      const client = await database.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [cacheKey]);
        const result = await operation({
          async reserve(periodKey, limit) {
            await client.query(
              `INSERT INTO datalastic_credit_budget (period_key, used_credits)
               VALUES ($1, 0)
               ON CONFLICT (period_key) DO NOTHING`,
              [periodKey],
            );
            const reservation = await client.query(
              `UPDATE datalastic_credit_budget
               SET used_credits = used_credits + 1, updated_at = NOW()
               WHERE period_key = $1 AND used_credits < $2
               RETURNING used_credits`,
              [periodKey, limit],
            );
            const usedCredits = Number(reservation.rows[0]?.used_credits);
            return {
              allowed: Number.isFinite(usedCredits),
              usedCredits: Number.isFinite(usedCredits) ? usedCredits : limit,
              limit,
              period: periodKey,
            };
          },
          async release(periodKey) {
            await client.query(
              `UPDATE datalastic_credit_budget
               SET used_credits = GREATEST(used_credits - 1, 0), updated_at = NOW()
               WHERE period_key = $1`,
              [periodKey],
            );
          },
        });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        if (error instanceof AisCoordinatorError) throw error;
        const databaseCode = typeof error?.code === "string" ? error.code : "UNKNOWN";
        console.error("[ais-coordinator] Budget database operation failed.", { code: databaseCode });
        throw new AisCoordinatorError(
          "AIS_BUDGET_UNAVAILABLE",
          "AIS budget protection is unavailable",
          503,
          { reason: databaseCode === "42P01" ? "BUDGET_TABLE_MISSING" : "DATABASE_ERROR" },
        );
      } finally {
        client.release();
      }
    },
  };
}

async function fetchLivePositionFromOpenWatersOrNeon(imo, fetchImpl = fetch) {
  let mmsi = null;
  let masterRow = null;
  const dbUrl = getConnectionString();
  if (dbUrl) {
    try {
      const database = getDatabase({ connectionString: dbUrl });
      const res = await database.pool.query(
        `SELECT imo_number, mmsi, vessel_name, dwt, draft_meters, latitude, longitude, fecha_ultima_actualizacion FROM vessels_master WHERE imo_number = $1 LIMIT 1`,
        [Number(imo)],
      );
      if (res.rows?.[0]) {
        masterRow = res.rows[0];
        mmsi = masterRow.mmsi ? String(masterRow.mmsi).trim() : null;
      }
    } catch {}
  }

  if (mmsi && mmsi.length === 9) {
    try {
      const headers = {
        "User-Agent": "CharterCorePro-ReeferCharter-PoC/1.0 (contacto@chartercorepro.com)",
        "Accept": "application/json",
      };
      const apiKey = env("OPENWATERS_API_KEY");
      if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

      const res = await fetchImpl(`https://ais.openwaters.io/v1/vessels/${mmsi}`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(6_000),
      });

      if (res.ok) {
        const json = await res.json();
        const props = json.properties || json.data || json || {};
        const coords = Array.isArray(json.geometry?.coordinates) ? json.geometry.coordinates : null;
        const longitude = coords ? Number(coords[0]) : Number(props.lon ?? props.longitude);
        const latitude = coords ? Number(coords[1]) : Number(props.lat ?? props.latitude);

        if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
          return {
            data: {
              imo: String(props.imo || imo),
              mmsi,
              name: props.name || masterRow?.vessel_name || "Unknown",
              latitude,
              longitude,
              speedKnots: toOptionalNumber(props.sog ?? props.speed),
              courseDegrees: toOptionalNumber(props.cog ?? props.course),
              headingDegrees: toOptionalNumber(props.heading),
              navigationStatus: props.nav_status !== undefined ? String(props.nav_status) : null,
              draught: Number(props.draught ?? props.draft) || Number(masterRow?.draft_meters) || null,
              maxDraught: Number(masterRow?.draft_meters) || null,
              destination: props.destination ? String(props.destination).trim() : null,
              destinationEta: props.eta ? String(props.eta).trim() : null,
              positionTimestamp: props.seen || props.timestamp || new Date().toISOString(),
            },
            meta: {
              source: "openwaters-rest",
              cacheStatus: "LIVE",
              circuitBreaker: "OPENWATERS_PRIMARY",
              fetchedAt: new Date().toISOString(),
            },
          };
        }
      }
    } catch (owErr) {
      console.warn(`[ais-coordinator] Open Waters live-position lookup failed for IMO ${imo}:`, owErr?.message || owErr);
    }
  }

  if (masterRow && Number.isFinite(Number(masterRow.latitude)) && Number.isFinite(Number(masterRow.longitude))) {
    return {
      data: {
        imo: String(imo),
        mmsi: mmsi || "",
        name: masterRow.vessel_name || "Unknown",
        latitude: Number(masterRow.latitude),
        longitude: Number(masterRow.longitude),
        speedKnots: null,
        courseDegrees: null,
        headingDegrees: null,
        navigationStatus: "Moored",
        draught: Number(masterRow.draft_meters) || null,
        maxDraught: Number(masterRow.draft_meters) || null,
        destination: null,
        destinationEta: null,
        positionTimestamp: masterRow.fecha_ultima_actualizacion ? new Date(masterRow.fecha_ultima_actualizacion).toISOString() : new Date().toISOString(),
      },
      meta: {
        source: "neon-vessels-master",
        cacheStatus: "FALLBACK_NEON",
        circuitBreaker: "NEON_DIRECT",
        fetchedAt: new Date().toISOString(),
      },
    };
  }

  throw new AisCoordinatorError("AIS_POSITION_UNAVAILABLE", "No live position found for this vessel", 404);
}

export function createAisCoordinator({
  fetchImpl = fetch,
  store = cacheStore(),
  budgetGate = createBudgetGate(),
  enrichRadarVessels = enrichDatalasticRadarVessels,
  now = () => Date.now(),
} = {}) {
  async function refresh({
    cacheKey,
    ttlMs,
    softStaleTtlMs,
    staleTtlMs,
    providerCall,
    normalize,
    formatValue,
    consumption = { module: "Core PRO", action: "Consulta API" },
  }, initialEnvelope) {
    if (inFlightRequests.has(cacheKey)) return inFlightRequests.get(cacheKey);
    if (!initialEnvelope) getDatalasticApiKey();

    const request = budgetGate.withRequestLock(cacheKey, async (budgetSession) => {
      const lockedNow = now();
      const lockedEnvelope = await readCache(store, cacheKey, lockedNow, { bypassMemory: true });
      if (lockedEnvelope?.expiresAt > lockedNow) {
        return responseFromEnvelope(lockedEnvelope, lockedNow, "HIT", null, null, formatValue);
      }

      const periodKey = getPeriodKey(new Date(lockedNow));
      const budget = await budgetSession.reserve(periodKey, getBudgetLimit());
      if (!budget.allowed) {
        consumptionMonitor.budgetBlocks += 1;
        if (lockedEnvelope) {
          return responseFromEnvelope(lockedEnvelope, lockedNow, "STALE", "BUDGET_LIMIT", budget, formatValue);
        }
        throw new AisCoordinatorError(
          "AIS_BUDGET_EXCEEDED",
          "AIS credit safety threshold reached",
          429,
          budget,
        );
      }

      let providerSucceeded = false;
      try {
        consumptionMonitor.providerRequests += 1;
        const payload = await providerCall(fetchImpl);
        providerSucceeded = true;
        consumptionMonitor.consumedCredits += 1;
        consumptionMonitor.lastConsumedAt = new Date(now()).toISOString();
        console.info(`Crédito Datalastic consumido por [${consumption.module}]: [${consumption.action}]`);
        const value = await normalize(payload);
        const storedAt = now();
        const envelope = {
          storedAt,
          expiresAt: storedAt + ttlMs,
          softStaleUntil: storedAt + softStaleTtlMs,
          staleUntil: storedAt + staleTtlMs,
          value,
        };
        memoryCache.set(cacheKey, envelope);
        await writePersistentEnvelope(store, cacheKey, envelope);
        return responseFromEnvelope(envelope, storedAt, "MISS", null, budget, formatValue);
      } catch (error) {
        if (!providerSucceeded) await budgetSession.release(periodKey);
        if (lockedEnvelope) {
          return responseFromEnvelope(
            lockedEnvelope,
            now(),
            "STALE",
            providerSucceeded ? "INVALID_PROVIDER_RESPONSE" : "PROVIDER_FAILURE",
            budget,
            formatValue,
          );
        }
        throw error;
      }
    }).catch((error) => {
      if (initialEnvelope) {
        return responseFromEnvelope(initialEnvelope, now(), "STALE", "COORDINATOR_FAILURE", null, formatValue);
      }
      if (error instanceof AisCoordinatorError) throw error;
      throw new AisCoordinatorError(
        "AIS_COORDINATOR_UNAVAILABLE",
        "AIS coordinator is temporarily unavailable",
        503,
      );
    });

    inFlightRequests.set(cacheKey, request);
    try {
      return await request;
    } finally {
      inFlightRequests.delete(cacheKey);
    }
  }

  async function execute({
    cacheKey,
    ttlMs,
    softStaleTtlMs = ttlMs,
    staleTtlMs,
    providerCall,
    normalize,
    formatValue = (value) => ({ data: value }),
    scheduleRefresh,
    consumption,
  }) {
    const initialNow = now();
    const initialEnvelope = await readCache(store, cacheKey, initialNow);
    if (initialEnvelope?.expiresAt > initialNow) {
      return responseFromEnvelope(initialEnvelope, initialNow, "HIT", null, null, formatValue);
    }

    const refreshOptions = {
      cacheKey,
      ttlMs,
      softStaleTtlMs,
      staleTtlMs,
      providerCall,
      normalize,
      formatValue,
      consumption,
    };
    if (initialEnvelope && softStaleUntil(initialEnvelope) > initialNow) {
      scheduleBackgroundRefresh(refresh(refreshOptions, initialEnvelope), scheduleRefresh, cacheKey);
      return responseFromEnvelope(initialEnvelope, initialNow, "STALE", "SOFT_STALE", null, formatValue);
    }

    return refresh(refreshOptions, initialEnvelope);
  }

  return {
    async getLivePosition(imoValue) {
      const imo = normalizeImo(imoValue);
      if (env("AIS_PROVIDER") !== "datalastic") {
        return await fetchLivePositionFromOpenWatersOrNeon(imo, fetchImpl);
      }
      return execute({
        cacheKey: `tracking/imo-${imo}.json`,
        ttlMs: configuredTtl("DATALASTIC_TRACKING_CACHE_TTL_MS", TRACKING_TTL_MS),
        staleTtlMs: TRACKING_STALE_TTL_MS,
        providerCall: (activeFetch) => fetchDatalastic("vessel", { imo }, activeFetch),
        normalize: normalizeLivePosition,
        consumption: { module: "Tracking", action: "Consultar posición AIS en vivo" },
      });
    },

    async getRadarTraffic(latitudeValue, longitudeValue, radiusValue = DEFAULT_RADAR_RADIUS_NM, options = {}) {
      const latitude = normalizeCoordinate(latitudeValue, "Latitude", -90, 90);
      const longitude = normalizeCoordinate(longitudeValue, "Longitude", -180, 180);
      const radius = normalizeRadius(radiusValue);
      const zoneLatitude = Number(latitude.toFixed(RADAR_COORDINATE_PRECISION));
      const zoneLongitude = Number(longitude.toFixed(RADAR_COORDINATE_PRECISION));

      if (env("AIS_PROVIDER") !== "datalastic") {
        return await fetchRadarFromDataBridgeOrNeon({
          lat: zoneLatitude,
          lon: zoneLongitude,
          radius,
          enrichRadarVessels,
          fetchImpl,
        });
      }

      const radarTtlMs = configuredTtl("DATALASTIC_RADAR_CACHE_TTL_MS", RADAR_TTL_MS);
      try {
        const result = await execute({
          cacheKey: `radar/v2/${zoneLatitude}_${zoneLongitude}_${radius}nm.json`,
          ttlMs: radarTtlMs,
          softStaleTtlMs: radarTtlMs + RADAR_SOFT_STALE_WINDOW_MS,
          staleTtlMs: RADAR_STALE_TTL_MS,
          providerCall: (activeFetch) => fetchDatalastic("vessel_inradius", {
            lat: zoneLatitude,
            lon: zoneLongitude,
            radius,
          }, activeFetch),
          normalize: async (payload) => {
            const radarVessels = normalizeRadarTraffic(payload);
            try {
              const enriched = await enrichRadarVessels(radarVessels);
              return {
                data: enriched.vessels,
                sourceCounts: enriched.counts,
              };
            } catch (error) {
              console.warn(
                "[ais-coordinator] Neon enrichment unavailable; caching Datalastic snapshot.",
                error instanceof Error ? error.message : String(error),
              );
              return {
                data: radarVessels,
                sourceCounts: {
                  liveRadar: radarVessels.length,
                  technicalMatches: 0,
                },
              };
            }
          },
          formatValue: (value) => ({
            data: Array.isArray(value?.data) ? value.data : [],
            sourceCounts: value?.sourceCounts ?? { liveRadar: 0, technicalMatches: 0 },
          }),
          scheduleRefresh: options.scheduleRefresh,
          consumption: { module: "Tracking / Radar", action: "Ejecutar barrido AIS por radio" },
        });

        if (!result?.data || result.data.length === 0) {
          console.info("[ais-coordinator] Datalastic devolvió 0 buques, conmutando a AISStream + Neon fallback");
          return await fetchAisStreamAndNeonFallback({ lat: zoneLatitude, lon: zoneLongitude, radius });
        }
        return result;
      } catch (error) {
        console.warn("[ais-coordinator] Conmutando a AISStream + Neon fallback ante error de Datalastic:", error?.message || error);
        return await fetchAisStreamAndNeonFallback({ lat: zoneLatitude, lon: zoneLongitude, radius });
      }
    },

    async getVesselParticulars(imoValue) {
      const imo = normalizeImo(imoValue);
      return execute({
        cacheKey: `particulars/imo-${imo}.json`,
        ttlMs: configuredTtl("DATALASTIC_PARTICULARS_CACHE_TTL_MS", PARTICULARS_TTL_MS),
        staleTtlMs: PARTICULARS_STALE_TTL_MS,
        providerCall: (activeFetch) => fetchDatalastic("vessel_info", { imo }, activeFetch),
        normalize: normalizeVesselParticulars,
        consumption: { module: "Auditoría / Cálculo de Rutas", action: "Consultar ficha técnica por IMO" },
      });
    },
  };
}

let defaultCoordinator;

function coordinator() {
  defaultCoordinator ??= createAisCoordinator();
  return defaultCoordinator;
}

export async function getLivePosition(imo) {
  return coordinator().getLivePosition(imo);
}

export async function getRadarTraffic(lat, lon, radius = DEFAULT_RADAR_RADIUS_NM, options = {}) {
  return coordinator().getRadarTraffic(lat, lon, radius, options);
}

export async function getVesselParticulars(imo) {
  return coordinator().getVesselParticulars(imo);
}

export async function persistMerchantFleetInNeon(vessels, pool) {
  const list = Array.isArray(vessels) ? vessels : [];
  if (list.length === 0) return 0;
  let activePool = pool;
  if (!activePool) {
    const dbUrl = getConnectionString();
    if (!dbUrl) return 0;
    const database = getDatabase({ connectionString: dbUrl });
    activePool = database.pool;
  }
  if (!activePool) return 0;

  const STRICT_NOISE_RE = /\b(fishing|pesquero|pesca|trawler|tug|tugboat|remolcador|remolque|pusher|passenger|cruise|ferry|pleasure|yacht|sailing|dredger|vts|mark|point|danger|buoy|boya|military|sar|rescue|pilot|workboat|other|unknown)\b/i;
  const STRICT_CARGO_RE = /\b(bulk|bulker|cargo|carguero|coaster|cabotaje|container|tanker|petrolero|quimiquero|heavy load|heavy lift|break bulk|breakbulk|ro-ro|roro|cement|cementero|clinker|mpp|mpv|mmpp|freighter|merchant|refrigerated cargo|reefer|frigorifico|fruit carrier)\b/i;

  let savedCount = 0;
  for (const ship of list) {
    try {
      const rawType = String(ship.type || ship.classes || ship.vessel_type || ship.type_name || ship.vesselType || ship.vesselClass || ship.shipType || '').trim().toLowerCase();
      const numType = Number(ship.type || ship.shipType || ship.ShipType);

      if (STRICT_NOISE_RE.test(rawType)) continue;
      if (Number.isFinite(numType) && numType > 0) {
        if ((numType >= 20 && numType < 70) || numType >= 90) continue;
      }

      const isCargoType = STRICT_CARGO_RE.test(rawType) || (Number.isFinite(numType) && ((numType >= 70 && numType <= 79) || (numType >= 80 && numType <= 89) || numType === 71 || numType === 81));
      let dwt = Number(ship.dwt || ship.DWT || ship.deadweight) || null;
      let loa = Number(ship.loa || ship.loa_meters || ship.loaMeters || ship.length) || null;
      let beam = Number(ship.beam || ship.beam_meters || ship.beamMeters || ship.width) || null;
      let draught = Number(ship.draught || ship.draft || ship.draft_meters || ship.draftMeters || ship.MaximumStaticDraught) || null;

      // Calcular DWT paramétrico cuando falte DWT
      if ((!dwt || dwt <= 0) && loa && beam && draught && loa > 0 && beam > 0 && draught > 0) {
        dwt = Math.round(loa * beam * draught * 0.68);
      }

      if (!isCargoType && (!dwt || dwt < 500)) continue;

      const imoClean = String(ship.imo || ship.imo_number || ship.IMO || '').replace(/\D/g, '');
      const mmsiClean = String(ship.mmsi || ship.MMSI || '').replace(/\D/g, '');
      const imoNum = Number(imoClean);

      const vesselName = String(ship.name || ship.vesselName || ship.vessel_name || ship.ShipName || (imoNum > 1000000 ? `IMO ${imoNum}` : (mmsiClean ? `MMSI ${mmsiClean}` : 'COMMERCIAL VESSEL'))).trim().toUpperCase();
      const vesselType = String(ship.type || ship.classes || ship.vessel_type || ship.type_name || ship.vesselType || ship.vesselClass || 'GENERAL CARGO').trim().toUpperCase();
      const lat = Number(ship.lat ?? ship.latitude);
      const lon = Number(ship.lon ?? ship.lng ?? ship.longitude);
      const validLat = Number.isFinite(lat) && lat >= -90 && lat <= 90 ? lat : null;
      const validLon = Number.isFinite(lon) && lon >= -180 && lon <= 180 ? lon : null;

      if (imoNum > 1000000) {
        await activePool.query(`
          INSERT INTO vessels_master (
            imo_number, vessel_name, vessel_type, dwt, mmsi, latitude, longitude, draft_meters, loa_meters, beam_meters,
            process_status, audit_status, validation_status, fecha_ultima_actualizacion
          )
          VALUES ($1::integer, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'COMPLETED', 'VALIDATED', 'VALIDATED', NOW())
          ON CONFLICT (imo_number) DO UPDATE SET
            vessel_name = EXCLUDED.vessel_name,
            vessel_type = COALESCE(EXCLUDED.vessel_type, vessels_master.vessel_type),
            dwt = COALESCE(EXCLUDED.dwt, vessels_master.dwt),
            mmsi = COALESCE(EXCLUDED.mmsi, vessels_master.mmsi),
            latitude = COALESCE(EXCLUDED.latitude, vessels_master.latitude),
            longitude = COALESCE(EXCLUDED.longitude, vessels_master.longitude),
            draft_meters = COALESCE(EXCLUDED.draft_meters, vessels_master.draft_meters),
            loa_meters = COALESCE(EXCLUDED.loa_meters, vessels_master.loa_meters),
            beam_meters = COALESCE(EXCLUDED.beam_meters, vessels_master.beam_meters),
            fecha_ultima_actualizacion = NOW()
        `, [imoNum, vesselName, vesselType, dwt, mmsiClean || null, validLat, validLon, draught, loa, beam]);
        savedCount++;
      } else if (mmsiClean.length === 9) {
        await activePool.query(`
          UPDATE vessels_master SET
            vessel_name = $1,
            vessel_type = COALESCE($2, vessel_type),
            dwt = COALESCE($3, dwt),
            latitude = COALESCE($4, latitude),
            longitude = COALESCE($5, longitude),
            draft_meters = COALESCE($6, draft_meters),
            loa_meters = COALESCE($7, loa_meters),
            beam_meters = COALESCE($8, beam_meters),
            fecha_ultima_actualizacion = NOW()
          WHERE mmsi = $9
        `, [vesselName, vesselType, dwt, validLat, validLon, draught, loa, beam, mmsiClean]);
      }
    } catch (err) {
      console.warn("[persistMerchantFleetInNeon] Error indexing vessel:", err?.message || err);
    }
  }
  return savedCount;
}

function haversineNm(lat1, lon1, lat2, lon2) {
  const earthRadiusNm = 3440.065;
  const dLat = ((Number(lat2) - Number(lat1)) * Math.PI) / 180;
  const dLon = ((Number(lon2) - Number(lon1)) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((Number(lat1) * Math.PI) / 180) *
      Math.cos((Number(lat2) * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return earthRadiusNm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function digitsOnly(value) {
  return String(value ?? "").replace(/\D/g, "");
}

export async function fetchRadarFromDataBridgeOrNeon({
  lat,
  lon,
  radius = 30,
  enrichRadarVessels = enrichDatalasticRadarVessels,
  fetchImpl = fetch,
} = {}) {
  const latitude = Number(lat) || 0;
  const longitude = Number(lon) || 0;
  const r = Math.max(5, Math.min(100, Number(radius) || 30));

  const dataBridgeOrigin = String(
    env("DATA_BRIDGE_API_URL") ||
    env("DATA_BRIDGE_PROXY_ORIGIN") ||
    env("VITE_DATA_BRIDGE_API_URL") ||
    "https://calm-shortbread-55bcfc.netlify.app"
  ).replace(/\/+$/, "");

  let dataBridgeVessels = null;
  try {
    const lookupUrl = new URL(`${dataBridgeOrigin}/api/vessels/lookup`);
    lookupUrl.searchParams.set("lat", String(latitude));
    lookupUrl.searchParams.set("lon", String(longitude));
    lookupUrl.searchParams.set("radius", String(r));
    lookupUrl.searchParams.set("latitude", String(latitude));
    lookupUrl.searchParams.set("longitude", String(longitude));
    lookupUrl.searchParams.set("radiusNm", String(r));

    const headers = {
      Accept: "application/json",
      "User-Agent": "CharterCorePro-ReeferCharter-PoC/1.0 (contacto@chartercorepro.com)",
    };
    const apiSecret = env("DATA_BRIDGE_API_SECRET") || env("VITE_DATA_BRIDGE_API_SECRET");
    if (apiSecret) headers["Authorization"] = `Bearer ${apiSecret}`;
    const apiKey = env("DATA_BRIDGE_API_KEY") || env("VITE_DATA_BRIDGE_API_KEY");
    if (apiKey) headers["x-api-key"] = apiKey;

    let response = await fetchImpl(lookupUrl.href, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(10_000),
    });

    if (response.status === 405) {
      response = await fetchImpl(`${dataBridgeOrigin}/api/vessels/lookup`, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          lat: latitude,
          lon: longitude,
          radius: r,
          latitude,
          longitude,
          radiusNm: r,
        }),
        signal: AbortSignal.timeout(10_000),
      });
    }

    if (response.ok) {
      const payload = await response.json().catch(() => null);
      const candidates = Array.isArray(payload?.vessels)
        ? payload.vessels
        : Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.rows)
        ? payload.rows
        : Array.isArray(payload)
        ? payload
        : [];
      if (candidates.length > 0) {
        dataBridgeVessels = candidates;
      }
    }
  } catch (err) {
    console.warn("[ais-coordinator] DataBridge lookup failed or timed out, executing Neon fallback:", err?.message || err);
  }

  let rawVessels = [];
  let isDataBridgeLive = false;

  if (Array.isArray(dataBridgeVessels) && dataBridgeVessels.length > 0) {
    isDataBridgeLive = true;
    rawVessels = dataBridgeVessels.map((v) => {
      const imo = digitsOnly(v.imo ?? v.imo_number ?? v.IMO);
      const mmsi = digitsOnly(v.mmsi ?? v.MMSI);
      const vLat = Number(v.latitude ?? v.lat);
      const vLon = Number(v.longitude ?? v.lon ?? v.lng);
      const distNm = Math.round(haversineNm(latitude, longitude, vLat, vLon) * 10) / 10;
      return {
        ...v,
        imo: imo || String(v.imo || ""),
        imo_number: imo || String(v.imo_number || v.imo || ""),
        mmsi: mmsi || String(v.mmsi || ""),
        name: String(v.name || v.vessel_name || v.vesselName || `MMSI ${mmsi}`).trim(),
        vesselName: String(v.vesselName || v.vessel_name || v.name || `MMSI ${mmsi}`).trim(),
        latitude: vLat,
        longitude: vLon,
        speed: toOptionalNumber(v.sog ?? v.speed),
        sog: toOptionalNumber(v.sog ?? v.speed),
        speedKnots: toOptionalNumber(v.sog ?? v.speed ?? v.speedKnots),
        cog: toOptionalNumber(v.cog ?? v.course),
        heading: toOptionalNumber(v.heading),
        navStatus: v.nav_status !== undefined ? String(v.nav_status) : (v.navStatus !== undefined ? String(v.navStatus) : undefined),
        destination: v.destination ? String(v.destination).trim() : undefined,
        vesselType: v.vessel_type || v.vesselType,
        dwt: Number(v.dwt ?? v.DWT) || undefined,
        draftMeters: Number(v.draft_meters ?? v.draftMeters ?? v.draft) || undefined,
        maxDraught: Number(v.draft_meters ?? v.draftMeters ?? v.draft) || undefined,
        loaMeters: Number(v.loa_meters ?? v.loaMeters ?? v.loa) || undefined,
        beamMeters: Number(v.beam_meters ?? v.beamMeters ?? v.beam) || undefined,
        flag: v.flag,
        yearBuilt: Number(v.year_built ?? v.yearBuilt) || undefined,
        has_gears: Boolean(v.has_gears ?? v.hasGears),
        hasGears: Boolean(v.has_gears ?? v.hasGears),
        distance_nm: distNm,
        distancePolNm: distNm,
        last_seen_at: v.last_seen_at || v.lastSeen || v.timestamp || new Date().toISOString(),
        source: "DATABRIDGE_LOOKUP",
        sourceOrigin: "DATABRIDGE_LOOKUP",
      };
    }).filter((v) => Number.isFinite(v.latitude) && Number.isFinite(v.longitude));
  }

  // Fallback de solo lectura sobre la base Neon compartida (ais_vessels 24h cruzado con vessels_master)
  if (rawVessels.length === 0) {
    const deltaLat = r / 60;
    const deltaLon = r / (60 * Math.max(0.2, Math.cos((latitude * Math.PI) / 180)));
    const swLat = Number(Math.max(-90, latitude - deltaLat).toFixed(4));
    const swLon = Number(Math.max(-180, longitude - deltaLon).toFixed(4));
    const neLat = Number(Math.min(90, latitude + deltaLat).toFixed(4));
    const neLon = Number(Math.min(180, longitude + deltaLon).toFixed(4));

    try {
      const dbUrl = getConnectionString();
      if (dbUrl) {
        const database = getDatabase({ connectionString: dbUrl });

        // Consulta ais_vessels últimas 24h cruzado con vessels_master
        let res = await database.pool.query(`
          SELECT 
            COALESCE(NULLIF(TRIM(m.imo_number::text), ''), NULLIF(TRIM(a.imo_number), '')) AS imo_number,
            COALESCE(NULLIF(TRIM(m.mmsi), ''), NULLIF(TRIM(a.mmsi), '')) AS mmsi,
            COALESCE(m.vessel_name, a.vessel_name, 'Buque sin nombre') AS vessel_name,
            m.dwt,
            COALESCE(m.vessel_type, a.vessel_type, 'General Cargo') AS vessel_type,
            COALESCE(m.draft_meters, a.draught) AS draft_meters,
            m.loa_meters,
            m.beam_meters,
            m.flag,
            m.year_built,
            m.has_gears,
            a.latitude,
            a.longitude,
            a.speed,
            a.course,
            a.heading,
            a.navigational_status,
            a.destination,
            a.draught,
            COALESCE(a.updated_at, a.last_seen_at) AS last_seen_at,
            a.raw_data
          FROM ais_vessels a
          LEFT JOIN vessels_master m ON (
            (NULLIF(TRIM(a.imo_number), '') IS NOT NULL AND a.imo_number ~ '^\\d+$' AND m.imo_number = a.imo_number::integer)
            OR (NULLIF(TRIM(a.mmsi), '') IS NOT NULL AND m.mmsi = a.mmsi)
          )
          WHERE a.latitude BETWEEN $1 AND $2
            AND a.longitude BETWEEN $3 AND $4
            AND COALESCE(a.updated_at, a.last_seen_at) >= NOW() - INTERVAL '24 hours'
          ORDER BY COALESCE(a.updated_at, a.last_seen_at) DESC
          LIMIT 100
        `, [swLat, neLat, swLon, neLon]);

        // Si ais_vessels no tiene posiciones recientes en este radio, consulta directamente vessels_master
        if (!res.rows || res.rows.length === 0) {
          res = await database.pool.query(`
            SELECT imo_number, mmsi, vessel_name, dwt, vessel_type, draft_meters, loa_meters, beam_meters, flag, year_built, has_gears, latitude, longitude, fecha_ultima_actualizacion AS last_seen_at
            FROM vessels_master
            WHERE latitude IS NOT NULL AND longitude IS NOT NULL
              AND latitude BETWEEN $1 AND $2
              AND longitude BETWEEN $3 AND $4
              AND dwt > 500
            ORDER BY dwt ASC
            LIMIT 100
          `, [swLat, neLat, swLon, neLon]);
        }

        rawVessels = (res.rows || []).map((r) => {
          const imoStr = r.imo_number ? String(r.imo_number).trim() : "";
          const mmsiStr = r.mmsi ? String(r.mmsi).trim() : "";
          const vLat = Number(r.latitude);
          const vLon = Number(r.longitude);
          const distNm = Math.round(haversineNm(latitude, longitude, vLat, vLon) * 10) / 10;
          return {
            imo: imoStr,
            imo_number: imoStr,
            mmsi: mmsiStr,
            name: r.vessel_name || `MMSI ${mmsiStr}`,
            vesselName: r.vessel_name || `MMSI ${mmsiStr}`,
            dwt: r.dwt !== null && r.dwt !== undefined ? Number(r.dwt) : undefined,
            DWT: r.dwt !== null && r.dwt !== undefined ? Number(r.dwt) : undefined,
            vesselType: r.vessel_type || "General Cargo",
            vessel_type: r.vessel_type || "General Cargo",
            draftMeters: toOptionalNumber(r.draft_meters ?? r.draught) ?? undefined,
            draft_meters: toOptionalNumber(r.draft_meters ?? r.draught) ?? undefined,
            maxDraught: toOptionalNumber(r.draft_meters ?? r.draught) ?? undefined,
            loaMeters: r.loa_meters !== null ? Number(r.loa_meters) : undefined,
            loa_meters: r.loa_meters !== null ? Number(r.loa_meters) : undefined,
            beamMeters: r.beam_meters !== null ? Number(r.beam_meters) : undefined,
            beam_meters: r.beam_meters !== null ? Number(r.beam_meters) : undefined,
            flag: r.flag || undefined,
            yearBuilt: r.year_built !== null ? Number(r.year_built) : undefined,
            year_built: r.year_built !== null ? Number(r.year_built) : undefined,
            has_gears: Boolean(r.has_gears),
            hasGears: Boolean(r.has_gears),
            latitude: vLat,
            longitude: vLon,
            speed: toOptionalNumber(r.speed),
            sog: toOptionalNumber(r.speed),
            speedKnots: toOptionalNumber(r.speed),
            cog: toOptionalNumber(r.course),
            heading: toOptionalNumber(r.heading),
            navStatus: r.navigational_status !== null && r.navigational_status !== undefined ? String(r.navigational_status) : undefined,
            destination: r.destination ? String(r.destination).trim() : undefined,
            distance_nm: distNm,
            distancePolNm: distNm,
            last_seen_at: r.last_seen_at ? new Date(r.last_seen_at).toISOString() : new Date().toISOString(),
            source: r.speed !== undefined ? "NEON_AIS_VESSELS" : "NEON_VESSELS_MASTER",
            sourceOrigin: r.speed !== undefined ? "NEON_AIS_VESSELS" : "NEON_VESSELS_MASTER",
            source_origins: [r.speed !== undefined ? "NEON_AIS_VESSELS" : "NEON_VESSELS_MASTER", "DATABRIDGE"],
          };
        }).filter((v) => Number.isFinite(v.latitude) && Number.isFinite(v.longitude));
      }
    } catch (neonErr) {
      console.warn("[ais-coordinator] Neon direct fallback error:", neonErr?.message || neonErr);
    }
  }

  let enriched = null;
  try {
    enriched = await enrichRadarVessels(rawVessels);
  } catch (enrichErr) {
    console.warn("[ais-coordinator] Local vessels_master enrichment warning:", enrichErr?.message || enrichErr);
  }

  const finalVessels = (enriched?.vessels ?? rawVessels).map((v) => {
    const vLat = Number(v.latitude ?? v.lat);
    const vLon = Number(v.longitude ?? v.lon ?? v.lng);
    const distNm = Number.isFinite(v.distance_nm)
      ? v.distance_nm
      : Math.round(haversineNm(latitude, longitude, vLat, vLon) * 10) / 10;
    return {
      ...v,
      distance_nm: distNm,
      distancePolNm: distNm,
      last_seen_at: v.last_seen_at || v.lastSeen || v.timestamp || new Date().toISOString(),
      source: v.source || (isDataBridgeLive ? "DATABRIDGE" : "NEON_VESSELS_MASTER"),
      source_origin: v.source_origin || v.source || "DATABRIDGE",
      source_origins: Array.isArray(v.source_origins) ? v.source_origins : [v.source || "DATABRIDGE"],
      data_source: "radar_live",
    };
  });

  return {
    data: finalVessels,
    sourceCounts: {
      liveRadar: finalVessels.length,
      technicalMatches: enriched?.counts?.technicalMatches ?? finalVessels.length,
    },
    meta: {
      source: isDataBridgeLive ? "databridge-lookup" : "databridge-neon-fallback",
      cacheStatus: isDataBridgeLive ? "DATABRIDGE_LIVE" : "FALLBACK_NEON",
      circuitBreaker: "DATABRIDGE_PRIMARY",
      fetchedAt: new Date().toISOString(),
    },
  };
}

export async function fetchAisStreamAndNeonFallback({ lat, lon, radius = 30, timeoutMs = 3500 } = {}) {
  const latitude = Number(lat) || 0;
  const longitude = Number(lon) || 0;
  const r = Math.max(5, Math.min(100, Number(radius) || 30));

  if (env("AIS_PROVIDER") !== "datalastic") {
    return await fetchRadarFromDataBridgeOrNeon({
      lat: latitude,
      lon: longitude,
      radius: r,
    });
  }

  const deltaLat = r / 60;
  const deltaLon = r / (60 * Math.max(0.2, Math.cos((latitude * Math.PI) / 180)));
  const swLat = Number(Math.max(-90, latitude - deltaLat).toFixed(4));
  const swLon = Number(Math.max(-180, longitude - deltaLon).toFixed(4));
  const neLat = Number(Math.min(90, latitude + deltaLat).toFixed(4));
  const neLon = Number(Math.min(180, longitude + deltaLon).toFixed(4));
  const boundingBoxes = [[[swLat, swLon], [neLat, neLon]]];

  const apiKey = String(env("AISSTREAM_API_KEY") || env("AISTREAM_API_KEY") || "").trim();
  const endpoint = String(env("AISSTREAM_WS_URL") || "wss://stream.aisstream.io/v0/stream").trim();

  const collectedMap = new Map();

  let WSClient = typeof globalThis.WebSocket !== "undefined" ? globalThis.WebSocket : null;
  if (!WSClient) {
    try {
      const wsMod = await import("ws");
      WSClient = wsMod.default || wsMod.WebSocket || wsMod;
    } catch {}
  }

  if (apiKey && WSClient) {
    try {
      await new Promise((resolve) => {
        let socket = null;
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { if (socket?.terminate) socket.terminate(); else socket?.close?.(); } catch {}
            resolve();
          }
        }, timeoutMs);

        try {
          socket = new WSClient(endpoint);

          const onOpen = () => {
            try {
              socket.send(JSON.stringify({
                APIKey: apiKey,
                BoundingBoxes: boundingBoxes,
                FilterMessageTypes: ["PositionReport", "ShipStaticData"],
              }));
            } catch {}
          };

          const onMsg = (rawEvt) => {
            try {
              const rawStr = typeof rawEvt === "string" ? rawEvt : (rawEvt?.data !== undefined ? (typeof rawEvt.data === "string" ? rawEvt.data : rawEvt.data?.toString?.()) : rawEvt?.toString?.());
              if (!rawStr) return;
              const parsed = JSON.parse(rawStr);
              const meta = parsed.MetaData || parsed.metadata || {};
              const msg = parsed.Message || parsed.message || {};
              const pos = msg.PositionReport || msg.StandardClassBPositionReport || msg.ExtendedClassBPositionReport || {};
              const st = msg.ShipStaticData || {};
              const mmsi = String(meta.MMSI || meta.mmsi || pos.UserID || '').replace(/\D/g, '');
              if (!mmsi) return;

              const existing = collectedMap.get(mmsi) || { mmsi };
              const dim = st.Dimension || {};
              const loaA = Number(dim.A) || 0;
              const loaB = Number(dim.B) || 0;
              const beamC = Number(dim.C) || 0;
              const beamD = Number(dim.D) || 0;
              const loa = (loaA + loaB) > 0 ? (loaA + loaB) : existing.loa;
              const beam = (beamC + beamD) > 0 ? (beamC + beamD) : existing.beam;
              const draught = Number(st.MaximumStaticDraught) || Number(pos.Draught) || existing.draught;
              const imo = String(st.ImoNumber || meta.IMO || existing.imo || '').replace(/\D/g, '');

              collectedMap.set(mmsi, {
                ...existing,
                imo: imo || existing.imo,
                name: String(meta.ShipName || st.Name || existing.name || `MMSI ${mmsi}`).trim(),
                latitude: Number(pos.Latitude ?? meta.latitude ?? existing.latitude),
                longitude: Number(pos.Longitude ?? meta.longitude ?? existing.longitude),
                speed: Number(pos.Sog ?? existing.speed ?? 0),
                sog: Number(pos.Sog ?? existing.speed ?? 0),
                speedKnots: Number(pos.Sog ?? existing.speed ?? 0),
                cog: Number(pos.Cog ?? existing.cog ?? 0),
                heading: Number(pos.TrueHeading ?? existing.heading ?? 0),
                navStatus: pos.NavigationalStatus !== undefined ? String(pos.NavigationalStatus) : existing.navStatus,
                destination: st.Destination ? String(st.Destination).trim() : existing.destination,
                vesselType: st.Type !== undefined ? String(st.Type) : existing.vesselType,
                loa,
                beam,
                draught,
                source: "AISSTREAM_LIVE",
                sourceOrigin: "AISSTREAM_LIVE",
              });
            } catch {}
          };

          const onErr = () => {
            if (!settled) { settled = true; clearTimeout(timer); resolve(); }
          };

          const onClose = () => {
            if (!settled) { settled = true; clearTimeout(timer); resolve(); }
          };

          if (typeof socket.on === "function") {
            socket.on("open", onOpen);
            socket.on("message", onMsg);
            socket.on("error", onErr);
            socket.on("close", onClose);
          } else {
            socket.onopen = onOpen;
            socket.onmessage = onMsg;
            socket.onerror = onErr;
            socket.onclose = onClose;
          }
        } catch {
          if (!settled) { settled = true; clearTimeout(timer); resolve(); }
        }
      });
    } catch (wsErr) {
      console.warn("[ais-coordinator] AISStream WebSocket fallback error:", wsErr?.message || wsErr);
    }
  }

  const liveVessels = Array.from(collectedMap.values()).filter(v => Number.isFinite(v.latitude) && Number.isFinite(v.longitude));

  // Enriquecer con Neon vessels_master
  let enriched = null;
  try {
    enriched = await enrichDatalasticRadarVessels(liveVessels);
  } catch (err) {
    console.warn("[ais-coordinator] Neon enrichment for AISStream failed:", err?.message || err);
  }

  let finalVessels = enriched?.vessels ?? liveVessels;

  // Si no se capturaron buques por WebSocket, consultar directamente vessels_master en Neon
  if (finalVessels.length === 0) {
    try {
      const dbUrl = getConnectionString();
      if (dbUrl) {
        const database = getDatabase({ connectionString: dbUrl });
        const res = await database.pool.query(`
          SELECT imo_number, mmsi, vessel_name, dwt, vessel_type, draft_meters, loa_meters, beam_meters, flag, latitude, longitude
          FROM vessels_master
          WHERE latitude IS NOT NULL AND longitude IS NOT NULL
            AND latitude BETWEEN $1 AND $2
            AND longitude BETWEEN $3 AND $4
            AND dwt > 500
          LIMIT 50
        `, [swLat, neLat, swLon, neLon]);
        finalVessels = res.rows.map(r => ({
          imo: String(r.imo_number),
          mmsi: String(r.mmsi || ''),
          name: r.vessel_name,
          vesselName: r.vessel_name,
          dwt: Number(r.dwt),
          vesselType: r.vessel_type,
          draftMeters: Number(r.draft_meters),
          maxDraught: Number(r.draft_meters),
          loaMeters: Number(r.loa_meters),
          beamMeters: Number(r.beam_meters),
          latitude: Number(r.latitude),
          longitude: Number(r.longitude),
          flag: r.flag,
          source: "NEON_VESSELS_MASTER",
          sourceOrigin: "NEON_VESSELS_MASTER",
        }));
      }
    } catch (neonErr) {
      console.warn("[ais-coordinator] Direct Neon fallback error:", neonErr?.message || neonErr);
    }
  }

  return {
    data: finalVessels,
    sourceCounts: {
      liveRadar: finalVessels.length,
      technicalMatches: enriched?.counts?.technicalMatches ?? finalVessels.length,
    },
    meta: {
      source: "aisstream-neon-fallback",
      cacheStatus: "FALLBACK_LIVE",
      circuitBreaker: "DATALASTIC_FAILOVER",
      fetchedAt: new Date().toISOString(),
    },
  };
}

export function getAisConsumptionSnapshot() {
  return {
    ...consumptionMonitor,
    activeRequests: inFlightRequests.size,
    cachedEntries: memoryCache.size,
  };
}

export async function getDatalasticCreditSnapshot() {
  const snapshot = getAisConsumptionSnapshot();
  const limit = getBudgetLimit();
  const period = getPeriodKey(new Date());

  try {
    const database = budgetDatabase();
    const result = await database.pool.query(
      `SELECT used_credits
       FROM datalastic_credit_budget
       WHERE period_key = $1
       LIMIT 1`,
      [period],
    );
    const usedCredits = Math.max(0, Number(result.rows[0]?.used_credits) || 0);
    return {
      ...snapshot,
      budget: {
        period,
        limit,
        usedCredits,
        remainingCredits: Math.max(0, limit - usedCredits),
      },
    };
  } catch {
    console.warn("[ais-coordinator] Datalastic credit snapshot unavailable.");
    return { ...snapshot, budget: null };
  }
}
