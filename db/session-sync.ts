import { ensureApplicationSchema, getPool } from "./index.js";

let isSchemaReady = false;

export const SESSION_SYNC_USER_ID = "1c8db801b-b053-4847-bbc4-edd7d0abbe0e";
export const SESSION_SYNC_ACTION_MODULE = "CORE_PRO_MATCHING";

export type SessionSyncData = {
  vessels: unknown[];
  updated_at: string;
  format?: string;
  source?: string;
  syncId?: string;
  created_at?: string;
  [key: string]: unknown;
};

type SessionSyncInput = {
  userId: string;
  lastSyncData: SessionSyncData;
  lastActionModule?: string;
  moduleType?: string;
};

export type SessionSyncRow = {
  userId: string;
  syncId: string;
  moduleType?: string;
  lastSyncData: SessionSyncData;
  lastActionModule: string;
  updatedAt: Date;
};

type SessionSyncDatabaseRow = {
  user_id: string;
  sync_id: string;
  module_type?: string;
  last_sync_data: SessionSyncData;
  last_action_module: string;
  updated_at: Date;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readCoordinate(scopes: Record<string, unknown>[], aliases: string[]) {
  for (const scope of scopes) {
    for (const alias of aliases) {
      const rawCoordinate = scope[alias];
      if (rawCoordinate === null || rawCoordinate === undefined || rawCoordinate === "") continue;
      const coordinate = Number(rawCoordinate);
      if (Number.isFinite(coordinate)) return coordinate;
    }
  }
  return null;
}

export function normalizeSessionSyncVessels(vessels: unknown[]) {
  const normalizedVessels = vessels.map((vessel) => {
    if (!isObject(vessel)) return null;

    const metadata = isObject(vessel.MetaData) ? vessel.MetaData : {};
    const positionReport = isObject(vessel.PositionReport) ? vessel.PositionReport : {};
    const metadataPositionReport = isObject(metadata.PositionReport) ? metadata.PositionReport : {};
    const scopes = [vessel, metadata, positionReport, metadataPositionReport];
    const latitude = readCoordinate(scopes, ["latitude", "lat", "Latitude", "AIS_Live_Lat", "LAT"]);
    const longitude = readCoordinate(scopes, ["longitude", "lon", "lng", "long", "Longitude", "AIS_Live_Lon", "LON", "LONG"]);

    if (latitude === null || longitude === null || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      return null;
    }

    return { ...vessel, latitude, longitude };
  });
  const invalidCoordinateIndex = normalizedVessels.findIndex((vessel) => vessel === null);

  return {
    vessels: invalidCoordinateIndex >= 0 ? [] : normalizedVessels as Record<string, unknown>[],
    invalidCoordinateIndex,
  };
}

function mapSessionSyncRow(row: SessionSyncDatabaseRow): SessionSyncRow {
  return {
    userId: row.user_id,
    syncId: row.sync_id,
    moduleType: row.module_type || row.last_action_module,
    lastSyncData: {
      ...row.last_sync_data,
      syncId: row.sync_id,
    },
    lastActionModule: row.last_action_module,
    updatedAt: row.updated_at,
  };
}

export async function upsertSessionSync(input: SessionSyncInput) {
  if (!isSchemaReady) {
    await ensureApplicationSchema();
    isSchemaReady = true;
  }
  const syncId = typeof input.lastSyncData.syncId === "string" ? input.lastSyncData.syncId.trim() : "";
  if (!syncId) {
    throw new Error("last_sync_data.syncId must be a non-empty string");
  }
  const normalizedVessels = normalizeSessionSyncVessels(input.lastSyncData.vessels);
  if (normalizedVessels.invalidCoordinateIndex >= 0) {
    throw new Error(`last_sync_data.vessels[${normalizedVessels.invalidCoordinateIndex}] must include valid latitude and longitude`);
  }

  const moduleType = (typeof input.moduleType === "string" && input.moduleType.trim())
    || (typeof input.lastActionModule === "string" && input.lastActionModule.trim())
    || SESSION_SYNC_ACTION_MODULE;
  const lastActionModule = input.lastActionModule || moduleType;

  const completeSyncData = {
    ...input.lastSyncData,
    syncId,
    vessels: normalizedVessels.vessels,
  };
  const serializedSyncData = JSON.stringify(completeSyncData);
  const result = await getPool().query<SessionSyncDatabaseRow>(
    `
      INSERT INTO session_sync (user_id, sync_id, module_type, last_action_module, last_sync_data, updated_at)
      VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
      ON CONFLICT (sync_id, module_type) DO UPDATE SET
        user_id = EXCLUDED.user_id,
        last_action_module = EXCLUDED.last_action_module,
        last_sync_data = EXCLUDED.last_sync_data,
        updated_at = NOW()
      RETURNING user_id, sync_id, module_type, last_action_module, last_sync_data, updated_at
    `,
    [input.userId, syncId, moduleType, lastActionModule, serializedSyncData],
  );

  return mapSessionSyncRow(result.rows[0]);
}

export async function fetchFleetRows() {
  if (!isSchemaReady) {
    await ensureApplicationSchema();
    isSchemaReady = true;
  }
  const result = await getPool().query<SessionSyncDatabaseRow>(`
    SELECT user_id, sync_id, COALESCE(module_type, last_action_module) AS module_type, last_sync_data, last_action_module, updated_at
    FROM session_sync
    ORDER BY updated_at DESC
  `);

  return result.rows.map(mapSessionSyncRow);
}

export async function getFleetRow(userId = SESSION_SYNC_USER_ID) {
  if (!isSchemaReady) {
    await ensureApplicationSchema();
    isSchemaReady = true;
  }
  const result = await getPool().query<SessionSyncDatabaseRow>(
    `
      SELECT user_id, sync_id, COALESCE(module_type, last_action_module) AS module_type, last_sync_data, last_action_module, updated_at
      FROM session_sync
      WHERE user_id = $1
      ORDER BY updated_at DESC
      LIMIT 1
    `,
    [userId],
  );

  return result.rows[0] ? mapSessionSyncRow(result.rows[0]) : undefined;
}

export async function getFleetRowBySyncId(syncId: string, userId = SESSION_SYNC_USER_ID) {
  if (!isSchemaReady) {
    await ensureApplicationSchema();
    isSchemaReady = true;
  }
  const normalizedSyncId = syncId.trim();
  if (!normalizedSyncId) return undefined;

  const result = await getPool().query<SessionSyncDatabaseRow>(
    `
      SELECT user_id, sync_id, COALESCE(module_type, last_action_module) AS module_type, last_sync_data, last_action_module, updated_at
      FROM session_sync
      WHERE sync_id = $1
      ORDER BY updated_at DESC
      LIMIT 1
    `,
    [normalizedSyncId],
  );

  return result.rows[0] ? mapSessionSyncRow(result.rows[0]) : undefined;
}
