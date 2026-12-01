import type { Config, Context } from "@netlify/functions";
import { createRequire } from "node:module";
import type { QueryResultRow } from "pg";
import { getPool } from "../../db/index.js";

type VesselMasterRow = QueryResultRow & {
  imo_number: number | string | null;
  vessel_name: string | null;
  mmsi: string | null;
  vessel_type: string | null;
  flag: string | null;
  dwt: number | null;
  gross_tonnage: number | string | null;
  year_built: number | string | null;
  latitude: number | null;
  longitude: number | null;
  current_destination: string | null;
  last_port: string | null;
  eta: Date | string | null;
  fecha_ultima_actualizacion: Date | string | null;
  source_payload: unknown;
};

type AisVesselRow = QueryResultRow & {
  imo_number: string;
  vessel_name: string | null;
  mmsi: string | null;
  vessel_type: string | null;
  latitude: number;
  longitude: number;
  source: string;
  audit_status: string;
  raw_data: unknown;
  last_seen_at: Date | string;
};

type BufferedTelemetryRow = QueryResultRow & {
  vessel_key: string;
  mmsi: string | null;
  vessel_name: string | null;
  vessel_type: string | null;
  latitude: number;
  longitude: number;
  speed_over_ground: number | null;
  course_over_ground: number | null;
  heading: number | null;
  observed_at: Date | string | null;
  fetched_at: Date | string;
  raw_data: unknown;
};

type UnknownRecord = Record<string, unknown>;

type AisStreamSocket = {
  on(event: "open" | "error" | "close", listener: () => void): void;
  on(event: "message", listener: (data: unknown) => void): void;
  send(payload: string): void;
  close(): void;
  terminate?(): void;
};

type AisStreamSocketConstructor = new (endpoint: string) => AisStreamSocket;

function asRecord(value: unknown): UnknownRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as UnknownRecord : {};
}

function firstValue(scopes: UnknownRecord[], keys: string[]): unknown {
  for (const scope of scopes) {
    for (const key of keys) {
      const value = scope[key];
      if (value !== undefined && value !== null && value !== "") return value;
    }
  }
  return null;
}

function textValue(scopes: UnknownRecord[], keys: string[]): string | null {
  const value = firstValue(scopes, keys);
  const text = String(value ?? "").trim();
  return text || null;
}

function numberValue(scopes: UnknownRecord[], keys: string[]): number | null {
  const value = firstValue(scopes, keys);
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isoValue(value: Date | string | null): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeQuery(value: string | null): string {
  const normalized = String(value || "")
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^(?:NOVI\b[\s:|/_-]*)+/i, "")
    .trim();
  const identifierMatch = normalized.match(/^(?:IMO|MMSI)?[\s:#/_-]*([\d\s.-]+)$/i);
  if (!identifierMatch) return normalized;
  const digits = identifierMatch[1].replace(/\D/g, "");
  return digits.length === 7 || digits.length === 9 ? digits : normalized;
}

function normalizeImo(value: string): string {
  const digits = value.replace(/\D/g, "");
  return digits.length === 7 ? digits : "";
}

function normalizeMmsi(value: string): string {
  const digits = value.replace(/\D/g, "");
  return digits.length === 9 ? digits : "";
}

function digitsOnly(value: unknown): string {
  return String(value ?? "").replace(/\D/g, "");
}

function mergeRecord(left: unknown, right: unknown): UnknownRecord {
  return { ...asRecord(left), ...asRecord(right) };
}

export function normalizeAisStreamSnapshot(value: unknown): UnknownRecord {
  const root = asRecord(value);
  const metadata = asRecord(root.MetaData || root.metadata);
  const message = asRecord(root.Message || root.message);
  const position = asRecord(
    message.PositionReport
    || message.StandardClassBPositionReport
    || message.ExtendedClassBPositionReport
    || root.PositionReport
    || root.StandardClassBPositionReport
    || root.ExtendedClassBPositionReport
    || root.position,
  );
  const staticData = asRecord(message.ShipStaticData || root.ShipStaticData || root.shipStaticData);
  const scopes = [root, metadata, message, position, staticData];
  const latitude = numberValue(scopes, ["Latitude", "latitude", "lat"]);
  const longitude = numberValue(scopes, ["Longitude", "longitude", "lon", "lng"]);
  const mmsi = digitsOnly(firstValue(scopes, ["MMSI", "mmsi", "UserID", "userId"]));
  const dim = asRecord(staticData.Dimension || message.Dimension || root.Dimension);
  const dimA = numberValue([dim], ["A"]) || 0;
  const dimB = numberValue([dim], ["B"]) || 0;
  const dimC = numberValue([dim], ["C"]) || 0;
  const dimD = numberValue([dim], ["D"]) || 0;
  const loa = (dimA + dimB) > 0 ? (dimA + dimB) : numberValue(scopes, ["loa", "loaMeters", "loa_meters", "Length", "length"]);
  const beam = (dimC + dimD) > 0 ? (dimC + dimD) : numberValue(scopes, ["beam", "beamMeters", "beam_meters", "Width", "width"]);
  const draught = numberValue(scopes, ["MaximumStaticDraught", "maximumStaticDraught", "draught", "Draught", "draft", "Draft", "currentDraft"]);
  const navigationalStatus = firstValue(scopes, ["NavigationalStatus", "navigationalStatus", "navStatus", "nav_status"]);

  return {
    name: textValue(scopes, ["ShipName", "shipName", "vesselName", "vessel_name", "Name", "name"]),
    imo: digitsOnly(firstValue(scopes, ["IMO", "imo", "ImoNumber", "imoNumber", "imo_number"])) || null,
    mmsi: mmsi || null,
    latitude,
    longitude,
    destination: textValue(scopes, ["Destination", "destination", "PortOfDestination", "currentDestination"]),
    vesselType: textValue(scopes, ["ShipType", "shipType", "Type", "vesselType", "vessel_type"]),
    speed: numberValue(scopes, ["Sog", "SOG", "sog", "SpeedOverGround", "speedOverGround", "speed"]),
    cog: numberValue(scopes, ["Cog", "COG", "cog", "CourseOverGround", "courseOverGround", "course"]),
    heading: numberValue(scopes, ["TrueHeading", "trueHeading", "Heading", "heading"]),
    timestamp: textValue(scopes, ["time_utc", "timestamp", "Timestamp", "receivedAt"]),
    loa,
    beam,
    draught,
    draft: draught,
    MaximumStaticDraught: draught,
    navigationalStatus: navigationalStatus !== null ? String(navigationalStatus) : null,
    navStatus: navigationalStatus !== null ? String(navigationalStatus) : null,
    rawData: root,
  };
}

export async function fetchOpenWatersVesselSnapshot(mmsiValue: string, timeoutMs = 6_000): Promise<UnknownRecord | null> {
  const mmsi = digitsOnly(mmsiValue);
  if (mmsi.length !== 9) return null;

  const endpoint = `https://ais.openwaters.io/v1/vessels/${mmsi}`;
  const headers: Record<string, string> = {
    "User-Agent": "CharterCorePro-ReeferCharter-PoC/1.0 (contacto@chartercorepro.com)",
    "Accept": "application/json",
  };
  const apiKey = String(process.env.OPENWATERS_API_KEY || "").trim();
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }

  try {
    const res = await fetch(endpoint, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return null;
    }
    const json = (await res.json()) as UnknownRecord;
    const props = asRecord(json.properties || json.data || json);
    const particulars = asRecord(props.particulars);
    const scopes = [props, particulars, json];
    const coords = Array.isArray((json.geometry as { coordinates?: unknown })?.coordinates)
      ? (json.geometry as { coordinates: number[] }).coordinates
      : (Array.isArray((props.geometry as { coordinates?: unknown })?.coordinates)
        ? (props.geometry as { coordinates: number[] }).coordinates
        : null);

    const longitude = coords ? Number(coords[0]) : numberValue(scopes, ["lon", "longitude", "lng"]);
    const latitude = coords ? Number(coords[1]) : numberValue(scopes, ["lat", "latitude"]);
    const draught = numberValue(scopes, ["draught", "draft", "currentDraft", "MaximumStaticDraught"]);
    const navStatus = firstValue(scopes, ["nav_status", "navigationalStatus", "navStatus"]);
    const sog = numberValue(scopes, ["sog", "speed", "speedKnots"]);
    const cog = numberValue(scopes, ["cog", "course"]);
    const heading = numberValue(scopes, ["heading", "true_heading"]);
    const seen = textValue(scopes, ["seen", "timestamp", "time_utc", "receivedAt"]);
    const dest = textValue(scopes, ["destination", "dest"]);
    const eta = textValue(scopes, ["eta"]);
    const imo = digitsOnly(firstValue(scopes, ["imo", "imo_number", "imoNumber"])) || null;
    const name = textValue(scopes, ["name", "shipname", "vessel_name", "vesselName"]);
    const vesselType = textValue(scopes, ["ship_type", "vessel_type", "vesselType", "type", "kind"]);
    const loa = numberValue(scopes, ["length", "loa", "loaMeters", "loa_meters"]);
    const beam = numberValue(scopes, ["width", "beam", "beamMeters", "beam_meters"]);

    return {
      name,
      vesselName: name,
      imo,
      mmsi,
      latitude,
      longitude,
      destination: dest,
      eta,
      vesselType,
      speed: sog,
      sog,
      cog,
      heading,
      timestamp: seen,
      seen,
      loa,
      beam,
      draught,
      draft: draught,
      MaximumStaticDraught: draught,
      navigationalStatus: navStatus !== null ? String(navStatus) : null,
      navStatus: navStatus !== null ? String(navStatus) : null,
      rawData: json,
    };
  } catch (err) {
    console.warn(`[vessel-live-profile] Open Waters request failed for MMSI ${mmsi}:`, err instanceof Error ? err.message : String(err));
    return null;
  }
}

async function fetchAisStreamSnapshot(target: string | number[][][], timeoutMs = 6_000): Promise<UnknownRecord | null> {
  const mmsi = typeof target === "string" ? digitsOnly(target) : "";
  if (mmsi.length === 9) {
    return await fetchOpenWatersVesselSnapshot(mmsi, timeoutMs);
  }
  return null;
}

export default async (request: Request, context: Context) => {
  if (request.method !== "GET") {
    return Response.json({ success: false, error: "Método no permitido." }, { status: 405 });
  }

  const url = new URL(request.url);
  const query = normalizeQuery(url.searchParams.get("q") || url.searchParams.get("mmsi") || url.searchParams.get("imo") || url.searchParams.get("name"));
  if (query.length < 2 || query.length > 80) {
    return Response.json({ success: false, error: "Introduce un IMO, MMSI o nombre de buque válido." }, { status: 400 });
  }

  const imo = normalizeImo(query);
  const mmsi = normalizeMmsi(query);

  try {
    const masterResult = await getPool().query<VesselMasterRow>(
      `
        SELECT
          imo_number,
          vessel_name,
          mmsi,
          vessel_type,
          flag,
          dwt,
          gross_tonnage,
          year_built,
          latitude,
          longitude,
          current_destination,
          last_port,
          eta,
          fecha_ultima_actualizacion,
          source_payload
        FROM vessels_master
        WHERE ($2 <> '' AND regexp_replace(COALESCE(
            imo_number::text,
            source_payload->>'imo',
            source_payload->>'IMO',
            source_payload->>'imo_number',
            source_payload#>>'{MetaData,IMO}',
            source_payload#>>'{Message,ShipStaticData,ImoNumber}',
            ''
          ), '\\D', '', 'g') = $2)
          OR ($3 <> '' AND regexp_replace(COALESCE(mmsi, source_payload->>'mmsi', source_payload#>>'{MetaData,MMSI}', ''), '\\D', '', 'g') = $3)
          OR lower(vessel_name) = lower($1)
          OR vessel_name ILIKE '%' || $1 || '%'
        ORDER BY
          CASE WHEN $2 <> '' AND regexp_replace(COALESCE(imo_number::text, source_payload->>'imo', source_payload->>'IMO', source_payload#>>'{MetaData,IMO}', ''), '\\D', '', 'g') = $2 THEN 0 ELSE 1 END,
          CASE WHEN $3 <> '' AND regexp_replace(COALESCE(mmsi, source_payload->>'mmsi', source_payload#>>'{MetaData,MMSI}', ''), '\\D', '', 'g') = $3 THEN 0 ELSE 1 END,
          CASE WHEN lower(vessel_name) = lower($1) THEN 0 ELSE 1 END,
          fecha_ultima_actualizacion DESC NULLS LAST
        LIMIT 1
      `,
      [query, imo, mmsi],
    );

    const master = masterResult.rows[0] || null;
    const resolvedImo = String(master?.imo_number || imo || "").replace(/\D/g, "");
    const resolvedMmsi = String(master?.mmsi || mmsi || "").trim();
    const resolvedName = String(master?.vessel_name || query).trim();

    const bufferedTelemetryResult = await getPool().query<BufferedTelemetryRow>(
      `
        SELECT
          vessel_key,
          mmsi::text,
          vessel_name,
          vessel_type,
          latitude,
          longitude,
          speed_over_ground,
          course_over_ground,
          heading,
          observed_at,
          fetched_at,
          raw_data
        FROM ais_telemetry_buffer
        WHERE latitude IS NOT NULL
          AND longitude IS NOT NULL
          AND (
            ($2 <> '' AND regexp_replace(COALESCE(
              raw_data->>'imo',
              raw_data->>'IMO',
              raw_data->>'imo_number',
              raw_data#>>'{MetaData,IMO}',
              raw_data#>>'{Message,ShipStaticData,ImoNumber}',
              raw_data#>>'{ShipStaticData,ImoNumber}',
              ''
            ), '\\D', '', 'g') = $2)
            OR ($3 <> '' AND mmsi::text = $3)
            OR lower(vessel_name) = lower($4)
            OR vessel_name ILIKE '%' || $1 || '%'
          )
        ORDER BY
          CASE WHEN $3 <> '' AND mmsi::text = $3 THEN 0 ELSE 1 END,
          CASE WHEN $2 <> '' AND regexp_replace(COALESCE(raw_data->>'imo', raw_data->>'IMO', raw_data->>'imo_number', raw_data#>>'{MetaData,IMO}', raw_data#>>'{Message,ShipStaticData,ImoNumber}', ''), '\\D', '', 'g') = $2 THEN 0 ELSE 1 END,
          CASE WHEN lower(vessel_name) = lower($4) THEN 0 ELSE 1 END,
          COALESCE(observed_at, fetched_at) DESC NULLS LAST
        LIMIT 1
      `,
      [query, resolvedImo, resolvedMmsi, resolvedName],
    );

    const aisResult = await getPool().query<AisVesselRow>(
      `
        SELECT
          imo_number,
          vessel_name,
          mmsi,
          vessel_type,
          latitude,
          longitude,
          source,
          audit_status,
          raw_data,
          last_seen_at
        FROM ais_vessels
        WHERE ($2 <> '' AND regexp_replace(imo_number, '\\D', '', 'g') = $2)
          OR ($3 <> '' AND mmsi = $3)
          OR lower(vessel_name) = lower($4)
          OR vessel_name ILIKE '%' || $1 || '%'
        ORDER BY
          CASE WHEN $2 <> '' AND regexp_replace(imo_number, '\\D', '', 'g') = $2 THEN 0 ELSE 1 END,
          CASE WHEN $3 <> '' AND mmsi = $3 THEN 0 ELSE 1 END,
          CASE WHEN lower(vessel_name) = lower($4) THEN 0 ELSE 1 END,
          CASE WHEN audit_status = 'VALIDATED' THEN 0 ELSE 1 END,
          last_seen_at DESC
        LIMIT 1
      `,
      [query, resolvedImo, resolvedMmsi, resolvedName],
    );

    const bufferedTelemetry = bufferedTelemetryResult.rows[0] || null;
    const ais = aisResult.rows[0] || null;
    const liveMmsi = digitsOnly(resolvedMmsi || bufferedTelemetry?.mmsi || ais?.mmsi || master?.mmsi);
    let liveAisStream: UnknownRecord | null = null;
    let liveFetchAttempted = false;

    if (liveMmsi.length === 9) {
      liveFetchAttempted = true;
      try {
        liveAisStream = await fetchOpenWatersVesselSnapshot(liveMmsi);
      } catch (error) {
        console.warn("[vessel-live-profile] Open Waters lookup unavailable; using local fallback.", {
          requestId: context.requestId,
          code: error instanceof Error && "code" in error ? String(error.code) : "OPENWATERS_UNAVAILABLE",
        });
      }
    }

    if (!master && !liveAisStream && !bufferedTelemetry && !ais) {
      return Response.json({
        success: true,
        found: false,
        query,
        vessel: null,
        message: "No se encontró ningún buque con ese IMO, MMSI o nombre.",
      }, { headers: { "cache-control": "no-store" } });
    }

    const masterPayload = asRecord(master?.source_payload);
    const masterMetadata = asRecord(masterPayload.MetaData || masterPayload.metadata);
    const masterMessage = asRecord(masterPayload.Message || masterPayload.message);
    const masterPosition = asRecord(masterMessage.PositionReport || masterMessage.positionReport || masterPayload.PositionReport || masterPayload.position);
    const masterStatic = asRecord(masterMessage.ShipStaticData || masterMessage.shipStaticData || masterPayload.ShipStaticData || masterPayload.shipStaticData);
    const bufferedTelemetryPayload = asRecord(bufferedTelemetry?.raw_data);
    const aisPayload = asRecord(ais?.raw_data);
    const aisMetadata = asRecord(aisPayload.MetaData || aisPayload.metadata);
    const aisMessage = asRecord(aisPayload.Message || aisPayload.message);
    const aisPosition = asRecord(aisMessage.PositionReport || aisMessage.positionReport || aisPayload.position || aisPayload.positionReport);
    const aisStatic = asRecord(aisMessage.ShipStaticData || aisMessage.shipStaticData || aisPayload.ShipStaticData || aisPayload.shipStaticData);
    const scopes = [liveAisStream || {}, bufferedTelemetryPayload, aisPosition, aisStatic, aisMessage, aisMetadata, aisPayload, masterPosition, masterStatic, masterMessage, masterMetadata, masterPayload];
    const latitude = numberValue([liveAisStream || {}], ["latitude", "lat"])
      ?? bufferedTelemetry?.latitude ?? ais?.latitude ?? master?.latitude
      ?? numberValue(scopes, ["Latitude", "latitude", "lat", "AIS_Live_Lat"]);
    const longitude = numberValue([liveAisStream || {}], ["longitude", "lon", "lng"])
      ?? bufferedTelemetry?.longitude ?? ais?.longitude ?? master?.longitude
      ?? numberValue(scopes, ["Longitude", "longitude", "lon", "lng", "AIS_Live_Lon"]);
    const hasPosition = Number.isFinite(Number(latitude)) && Number.isFinite(Number(longitude));
    const vesselName = textValue([liveAisStream || {}], ["vesselName", "vessel_name", "ShipName", "name"])
      || bufferedTelemetry?.vessel_name || ais?.vessel_name || master?.vessel_name || textValue(scopes, ["ShipName", "vesselName", "vessel_name", "name"]) || query;

    const positionUpdatedAt = textValue([liveAisStream || {}], ["timestamp", "observedAt", "observed_at", "time"])
      || isoValue(bufferedTelemetry?.observed_at || bufferedTelemetry?.fetched_at || ais?.last_seen_at || master?.fecha_ultima_actualizacion || null);
    const vessel = {
      name: vesselName,
      imo: textValue([liveAisStream || {}], ["imo", "IMO", "imo_number"]) || ais?.imo_number || master?.imo_number || resolvedImo || textValue(scopes, ["IMO", "imo", "imo_number"]),
      mmsi: textValue([liveAisStream || {}], ["mmsi", "MMSI"]) || bufferedTelemetry?.mmsi || ais?.mmsi || master?.mmsi || textValue(scopes, ["MMSI", "mmsi"]),
      vesselType: textValue([liveAisStream || {}], ["vesselType", "vessel_type", "ShipType", "shipType"]) || bufferedTelemetry?.vessel_type || ais?.vessel_type || master?.vessel_type || textValue(scopes, ["ShipType", "vesselType", "vessel_type"]),
      flag: master?.flag || textValue(scopes, ["Flag", "flag"]),
      dwt: master?.dwt ?? numberValue(scopes, ["DWT", "dwt", "deadweight"]),
      gt: master?.gross_tonnage ?? numberValue(scopes, ["GT", "gt", "GrossTonnage", "gross_tonnage"]),
      yearBuilt: master?.year_built ?? numberValue(scopes, ["YearBuilt", "yearBuilt", "year_built", "builtYear"]),
      destination: textValue([liveAisStream || {}], ["Destination", "destination", "currentDestination"]) || master?.current_destination || textValue(scopes, ["Destination", "destination", "currentDestination"]),
      lastPort: master?.last_port || textValue(scopes, ["LastPort", "lastPort", "last_port"]),
      eta: isoValue(master?.eta || null) || textValue(scopes, ["ETA", "eta"]),
      lat: hasPosition ? Number(latitude) : null,
      lon: hasPosition ? Number(longitude) : null,
      latitude: hasPosition ? Number(latitude) : null,
      longitude: hasPosition ? Number(longitude) : null,
      draught: numberValue([liveAisStream || {}], ["draught", "draft", "currentDraft", "MaximumStaticDraught"]) ?? numberValue(scopes, ["draught", "draft", "MaximumStaticDraught"]),
      draft: numberValue([liveAisStream || {}], ["draught", "draft", "currentDraft", "MaximumStaticDraught"]) ?? numberValue(scopes, ["draught", "draft", "MaximumStaticDraught"]),
      nav_status: firstValue([liveAisStream || {}], ["nav_status", "navStatus", "navigationalStatus"]) ?? firstValue(scopes, ["nav_status", "navStatus", "navigationalStatus"]),
      navStatus: firstValue([liveAisStream || {}], ["nav_status", "navStatus", "navigationalStatus"]) ?? firstValue(scopes, ["nav_status", "navStatus", "navigationalStatus"]),
      seen: textValue([liveAisStream || {}], ["seen", "timestamp", "observedAt", "observed_at", "time"]) || positionUpdatedAt,
      speed: numberValue([liveAisStream || {}], ["speed", "speed_over_ground", "SpeedOverGround", "SOG", "sog"]) ?? bufferedTelemetry?.speed_over_ground ?? numberValue(scopes, ["SpeedOverGround", "speedOverGround", "speed_over_ground", "SOG", "sog"]),
      cog: numberValue([liveAisStream || {}], ["course", "course_over_ground", "CourseOverGround", "COG", "cog"]) ?? bufferedTelemetry?.course_over_ground ?? numberValue(scopes, ["CourseOverGround", "courseOverGround", "course_over_ground", "COG", "cog"]),
      heading: numberValue([liveAisStream || {}], ["heading", "TrueHeading", "trueHeading", "Heading"]) ?? bufferedTelemetry?.heading ?? numberValue(scopes, ["TrueHeading", "trueHeading", "heading", "Heading"]),
      timestamp: positionUpdatedAt,
      position: hasPosition
        ? { lat: Number(latitude), lng: Number(longitude), latitude: Number(latitude), longitude: Number(longitude) }
        : null,
      positionUpdatedAt,
      positionSource: liveAisStream ? "AISSTREAM_LIVE" : (bufferedTelemetry ? "AIS_BUFFER" : (ais?.source || (master && hasPosition ? "vessels_master" : null))),
      telemetryLive: Boolean(liveAisStream),
      liveFetchAttempted,
      liveFetchedAt: liveAisStream ? new Date().toISOString() : null,
      auditStatus: ais?.audit_status || masterPayload.audit_status || null,
    };

    return Response.json({
      success: true,
      found: true,
      generatedAt: new Date().toISOString(),
      vessel: {
        ...vessel,
        speedKnots: vessel.speed,
        course: vessel.cog,
      },
    }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    console.error("[vessel-live-profile] Lookup failed.", {
      requestId: context.requestId,
      query,
      error: error instanceof Error ? error.message : String(error),
    });
    return Response.json({ success: false, error: "No fue posible consultar el maestro de buques y AIS." }, { status: 500 });
  }
};

export const config: Config = {
  path: "/api/v1/vessel/live-profile",
  method: "GET",
};
