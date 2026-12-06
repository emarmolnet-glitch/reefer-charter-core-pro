import type { Config } from "@netlify/functions";
import { ensureApplicationSchema } from "../../db/index.js";
import {
  fetchFleetRows,
  normalizeSessionSyncVessels,
  SESSION_SYNC_ACTION_MODULE,
  SESSION_SYNC_USER_ID,
  upsertSessionSync,
} from "../../db/session-sync.js";

let isSchemaReady = false;

type SessionSyncRequest = {
  user_id?: unknown;
  sync_id?: unknown;
  module_type?: unknown;
  last_sync_data?: unknown;
  last_action_module?: unknown;
};

const MAX_SYNC_PAYLOAD_BYTES = 10 * 1024 * 1024;

const headers: Record<string, string> = {
  "cache-control": "no-store",
};

function readContentLength(req: Request) {
  const contentLength = Number(req.headers.get("content-length"));
  return Number.isFinite(contentLength) && contentLength >= 0 ? contentLength : null;
}

function payloadTooLarge() {
  return Response.json({ success: false, error: "Payload exceeds the 10 MB limit" }, { status: 413, headers });
}

async function forwardToDataBridgeIfConfigured(payload: unknown, syncId: string, lang: string) {
  const apiUrl = String(process.env.DATA_BRIDGE_API_URL || process.env.VITE_DATA_BRIDGE_API_URL || "").trim();
  if (!apiUrl) return;
  try {
    const endpoint = new URL("/api/dual-trading-chartering-sync", `${apiUrl.replace(/\/+$/, "")}/`);
    const secret = String(process.env.DATA_BRIDGE_API_SECRET || process.env.VITE_DATA_BRIDGE_API_SECRET || "").trim();
    await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Maritime-Lang": lang,
        "X-Sync-Id": syncId,
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      },
      body: JSON.stringify(payload),
    }).catch((err) => console.warn("[session-sync] DataBridge forward warning:", err?.message || err));
  } catch (err) {
    console.warn("[session-sync] DataBridge forward warning:", err);
  }
}

export default async (req: Request) => {
  const maritimeLang = req.headers.get("x-maritime-lang") || "en";
  const headerSyncId = req.headers.get("x-sync-id") || "";

  if (req.method === "GET") {
    if (!isSchemaReady) {
      await ensureApplicationSchema();
      isSchemaReady = true;
    }
    const rows = await fetchFleetRows();
    return Response.json({ success: true, session_sync: rows }, {
      headers: {
        ...headers,
        "X-Maritime-Lang": maritimeLang,
        ...(headerSyncId ? { "X-Sync-Id": headerSyncId } : {}),
      },
    });
  }

  if (req.method !== "POST") {
    return Response.json({ success: false, error: "Method not allowed" }, { status: 405, headers });
  }

  try {
    const contentLength = readContentLength(req);
    if (contentLength !== null && contentLength > MAX_SYNC_PAYLOAD_BYTES) return payloadTooLarge();

    const rawBody = await req.text();
    if (Buffer.byteLength(rawBody, "utf8") > MAX_SYNC_PAYLOAD_BYTES) return payloadTooLarge();

    const body = JSON.parse(rawBody) as SessionSyncRequest | null;
    if (!body || typeof body !== "object") {
      return Response.json({ success: false, error: "A JSON body is required" }, { status: 400, headers });
    }

    const userId = typeof body.user_id === "string" && body.user_id.trim()
      ? body.user_id.trim()
      : SESSION_SYNC_USER_ID;

    const moduleType = (typeof body.module_type === "string" && body.module_type.trim())
      || (typeof body.last_action_module === "string" && body.last_action_module.trim())
      || SESSION_SYNC_ACTION_MODULE;

    const lastActionModule = typeof body.last_action_module === "string" && body.last_action_module.trim()
      ? body.last_action_module.trim()
      : moduleType;

    const lastSyncData = body.last_sync_data as Record<string, unknown> | null;
    if (!lastSyncData || typeof lastSyncData !== "object" || Array.isArray(lastSyncData)) {
      return Response.json({ success: false, error: "last_sync_data must be an object" }, { status: 400, headers });
    }

    if (lastSyncData.format !== "v2") {
      return Response.json({ success: false, error: "last_sync_data.format must be v2" }, { status: 400, headers });
    }

    const syncId = typeof lastSyncData.syncId === "string" && lastSyncData.syncId.trim()
      ? lastSyncData.syncId.trim()
      : typeof lastSyncData.sync_id === "string" && lastSyncData.sync_id.trim()
        ? lastSyncData.sync_id.trim()
        : typeof body.sync_id === "string" && body.sync_id.trim()
          ? body.sync_id.trim()
          : headerSyncId.trim();

    if (!syncId) {
      return Response.json({ success: false, error: "last_sync_data.syncId must be a non-empty string" }, { status: 400, headers });
    }

    if (!Array.isArray(lastSyncData.vessels)) {
      return Response.json({ success: false, error: "last_sync_data.vessels must be an array" }, { status: 400, headers });
    }
    const normalizedVessels = normalizeSessionSyncVessels(lastSyncData.vessels);
    if (normalizedVessels.invalidCoordinateIndex >= 0) {
      return Response.json({
        success: false,
        error: `last_sync_data.vessels[${normalizedVessels.invalidCoordinateIndex}] must include valid latitude and longitude`,
      }, { status: 400, headers });
    }

    if (typeof lastSyncData.updated_at !== "string" || Number.isNaN(Date.parse(lastSyncData.updated_at))) {
      return Response.json({ success: false, error: "last_sync_data.updated_at must be an ISO date" }, { status: 400, headers });
    }

    const canonicalSyncData = { ...lastSyncData };
    delete canonicalSyncData.sync_id;
    const completeSyncData = {
      ...canonicalSyncData,
      format: "v2",
      syncId,
      vessels: normalizedVessels.vessels,
      updated_at: lastSyncData.updated_at,
    };

    if (!isSchemaReady) {
      await ensureApplicationSchema();
      isSchemaReady = true;
    }

    const savedSync = await upsertSessionSync({
      userId,
      lastSyncData: completeSyncData,
      lastActionModule,
      moduleType,
    });

    const savedVessels = Array.isArray(savedSync.lastSyncData.vessels) ? savedSync.lastSyncData.vessels : [];
    if (savedSync.lastSyncData.syncId !== syncId || savedVessels.length !== normalizedVessels.vessels.length) {
      throw new Error("Persisted session sync does not match the submitted v2 payload");
    }

    // Forward to DataBridge if configured, with X-Maritime-Lang and X-Sync-Id
    await forwardToDataBridgeIfConfigured(
      {
        operation: {
          syncid: syncId,
          user_id: userId,
          module_type: moduleType,
          last_sync_data: completeSyncData,
        },
      },
      syncId,
      maritimeLang,
    );

    const responseHeaders = {
      ...headers,
      "X-Maritime-Lang": maritimeLang,
      "X-Sync-Id": syncId,
    };

    return Response.json({
      ...savedSync.lastSyncData,
      success: true,
      available: savedVessels.length > 0,
      vessel_count: savedVessels.length,
      session_sync: {
        user_id: savedSync.userId,
        sync_id: savedSync.syncId,
        module_type: savedSync.moduleType || moduleType,
        last_sync_data: savedSync.lastSyncData,
        vessel_count: savedVessels.length,
        last_action_module: savedSync.lastActionModule,
        updated_at: savedSync.updatedAt,
      },
    }, { status: 200, headers: responseHeaders });
  } catch (error: any) {
    if (error instanceof SyntaxError) {
      return Response.json({ success: false, error: "Invalid JSON body" }, { status: 400, headers });
    }

    console.error("[session-sync] Core PRO matching sync failed.", error);
    const errorDetails = error?.message || "Session sync failed";
    return Response.json({ success: false, error: errorDetails }, { status: 500, headers });
  }
};

export const config: Config = {
  path: "/api/session-sync",
};
