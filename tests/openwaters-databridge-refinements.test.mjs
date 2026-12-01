import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

test("(a) map_loader.js: startPersistentAisStream starts with { mmsi } without old key blocking", () => {
  const code = fs.readFileSync("./map_loader.js", "utf8");

  let sentPayload = null;
  let wsEndpoint = null;
  let customEvents = [];

  class MockWebSocket {
    constructor(url) {
      wsEndpoint = url;
      this.readyState = 1;
      setTimeout(() => {
        if (this.onopen) this.onopen();
      }, 5);
    }
    send(str) {
      sentPayload = JSON.parse(str);
    }
    close() {
      this.readyState = 3;
      if (this.onclose) this.onclose();
    }
  }

  const domWindow = {
    WebSocket: MockWebSocket,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: (ev) => { customEvents.push(ev); },
    location: { origin: "http://localhost:3000" },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }),
    },
  };

  const context = vm.createContext({
    window: domWindow,
    WebSocket: MockWebSocket,
    CustomEvent: class CustomEvent {
      constructor(name, init) {
        this.type = name;
        this.detail = init?.detail;
      }
    },
    document: domWindow.document,
    navigator: { userAgent: "test" },
    localStorage: { getItem: () => null, setItem: () => {} },
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });

  vm.runInContext(code, context);

  const MapLoader = context.window.MapLoader;
  assert.ok(MapLoader, "MapLoader should be attached to window");

  // 1. Test startPersistentAisStream with { mmsi }
  const result = MapLoader.startPersistentAisStream(
    "wss://stream.aisstream.io/v0/stream", // pass legacy endpoint to verify rewriting
    "",
    null,
    { mmsi: "305666000" }
  );

  assert.equal(result.started, true, "WebSocket should start successfully with mmsi");
  assert.equal(result.mmsi, "305666000", "Result should return target mmsi");
  assert.equal(wsEndpoint, "wss://ais.openwaters.io/v1/stream", "Legacy aisstream.io endpoint must be rewritten to Open Waters");

  // Verify subscription payload is Open Waters v1 format
  const payload = MapLoader.getAisStreamSubscriptionPayload();
  assert.equal(payload.type, "subscribe");
  assert.equal(payload.snapshot, true);
  assert.equal(payload.mmsi[0], 305666000);

  // 2. Test that invalid/empty input returns null without global world fallback
  const emptyRes = MapLoader.startPersistentAisStream(null, "", null, {});
  assert.equal(emptyRes.started, false, "Should not start without MMSI or valid bounding box");
  assert.equal(emptyRes.reason, "tracking-bounds-or-mmsi-required");

  // 3. Test onmessage parses data.message and ignores non-event messages
  let wsInstance = null;
  class CapturingWs extends MockWebSocket {
    constructor(url) {
      super(url);
      wsInstance = this;
    }
  }
  context.window.WebSocket = CapturingWs;
  context.WebSocket = CapturingWs;

  MapLoader.startPersistentAisStream(null, "", null, { mmsi: "305666000" });
  assert.ok(wsInstance, "WebSocket instance should be created");

  // Non-event message should be ignored
  customEvents = [];
  wsInstance.onmessage({ data: JSON.stringify({ type: "ping" }) });
  assert.equal(customEvents.length, 0, "Non-event frame must be ignored");

  // Event with data.message fields
  wsInstance.onmessage({
    data: JSON.stringify({
      type: "event",
      message: {
        MMSI: 305666000,
        PositionReport: {
          Latitude: 36.123,
          Longitude: -5.456,
          Sog: 12.4,
          Cog: 180.5,
          TrueHeading: 181,
          NavigationalStatus: 0,
        },
        ShipStaticData: {
          Name: "REEFER TEST",
          Destination: "ROTTERDAM",
          MaximumStaticDraught: 7.2,
          ImoNumber: 9123456,
        },
      },
    }),
  });

  assert.equal(customEvents.length, 1, "Should emit tracking:aisstream-update event");
  const emitted = customEvents[0].detail.vessel;
  assert.equal(emitted.mmsi, "305666000");
  assert.equal(emitted.speed, 12.4);
  assert.equal(emitted.cog, 180.5);
  assert.equal(emitted.heading, 181);
  assert.equal(emitted.navStatus, "0");
  assert.equal(emitted.destination, "ROTTERDAM");
  assert.equal(emitted.draft, 7.2);
});

test("(b) aisCoordinator: missing speed/sog/heading are NOT converted to 0", async () => {
  const { fetchRadarFromDataBridgeOrNeon } = await import("../netlify/functions/_shared/aisCoordinator.js");

  // Mock fetchImpl returning DataBridge vessels with NO sog/heading
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      vessels: [
        {
          imo: 9123456,
          mmsi: 205494000,
          name: "NO_TELEMETRY_VESSEL",
          lat: 51.92,
          lon: 4.48,
          // sog and heading are omitted
          dwt: 5000,
        },
      ],
    }),
  });

  const result = await fetchRadarFromDataBridgeOrNeon({
    lat: 51.92,
    lon: 4.48,
    radius: 30,
    fetchImpl: mockFetch,
    enrichRadarVessels: async (v) => ({ vessels: v, counts: { liveRadar: v.length, technicalMatches: 0 } }),
  });

  assert.ok(result.data.length > 0, "Should have 1 vessel");
  const v = result.data[0];
  assert.equal(v.speed, null, "speed must be null, not 0");
  assert.equal(v.sog, null, "sog must be null, not 0");
  assert.equal(v.speedKnots, null, "speedKnots must be null, not 0");
  assert.equal(v.cog, null, "cog must be null, not 0");
  assert.equal(v.heading, null, "heading must be null, not 0");
});

test("(c) aisCoordinator: DataBridge GET/POST fallback and vessels/data/rows support", async () => {
  const { fetchRadarFromDataBridgeOrNeon } = await import("../netlify/functions/_shared/aisCoordinator.js");

  // 1. Test POST fallback on 405 Method Not Allowed
  let getCalled = false;
  let postCalled = false;
  let postBody = null;
  let userAgentHeader = null;

  const mockFetch405 = async (url, opts) => {
    userAgentHeader = opts.headers?.["User-Agent"];
    if (opts.method === "GET") {
      getCalled = true;
      return { ok: false, status: 405, json: async () => ({}) };
    }
    if (opts.method === "POST") {
      postCalled = true;
      postBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          rows: [
            {
              imo: 9555123,
              mmsi: 305111222,
              name: "POST_FALLBACK_VESSEL",
              latitude: 36.13,
              longitude: -5.44,
              sog: 14.2,
              cog: 90,
              heading: 92,
            },
          ],
        }),
      };
    }
    return { ok: false, status: 500 };
  };

  const postResult = await fetchRadarFromDataBridgeOrNeon({
    lat: 36.13,
    lon: -5.44,
    radius: 20,
    fetchImpl: mockFetch405,
    enrichRadarVessels: async (v) => ({ vessels: v, counts: { liveRadar: v.length, technicalMatches: 0 } }),
  });

  assert.equal(getCalled, true, "Should have attempted GET first");
  assert.equal(postCalled, true, "Should have fallen back to POST on 405");
  assert.equal(userAgentHeader, "CharterCorePro-ReeferCharter-PoC/1.0 (contacto@chartercorepro.com)");
  assert.equal(postBody.lat, 36.13);
  assert.equal(postBody.lon, -5.44);
  assert.equal(postBody.radius, 20);
  assert.equal(postResult.data.length, 1);
  assert.equal(postResult.data[0].name, "POST_FALLBACK_VESSEL");
  assert.equal(postResult.data[0].speed, 14.2);

  // 2. Test support for { data: [...] } payload structure
  const mockFetchDataPayload = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: [
        {
          imo: 9888123,
          mmsi: 244123456,
          name: "DATA_PROP_VESSEL",
          lat: 51.92,
          lon: 4.48,
        },
      ],
    }),
  });

  const dataResult = await fetchRadarFromDataBridgeOrNeon({
    lat: 51.92,
    lon: 4.48,
    radius: 10,
    fetchImpl: mockFetchDataPayload,
    enrichRadarVessels: async (v) => ({ vessels: v, counts: { liveRadar: v.length, technicalMatches: 0 } }),
  });

  assert.equal(dataResult.data.length, 1);
  assert.equal(dataResult.data[0].name, "DATA_PROP_VESSEL");
});

test("(d) vessel-live-profile: extracts particulars from properties.particulars", async () => {
  const mod = await import("../netlify/functions/vessel-live-profile.ts");
  const liveProf = mod.default?.default ? mod.default : mod;
  assert.ok(typeof liveProf.fetchOpenWatersVesselSnapshot === "function");

  // Mock global fetch for this call
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      type: "Feature",
      id: 305666000,
      geometry: { type: "Point", coordinates: [-0.117, 50.287] },
      properties: {
        mmsi: 305666000,
        sog: 8.5,
        cog: 120,
        heading: 121,
        nav_status: 0,
        seen: "2026-12-01T09:40:00Z",
        destination: "HAMBURG",
        eta: "12-05 10:00",
        particulars: {
          imo: 9376452,
          name: "PARTICULARS_SHIP",
          draught: 6.8,
          length: 125,
          width: 15,
          ship_type: "Reefer",
        },
      },
    }),
  });

  try {
    const snap = await liveProf.fetchOpenWatersVesselSnapshot("305666000", 5000);
    assert.ok(snap, "Snapshot should be returned");
    assert.equal(snap.imo, "9376452", "imo should be extracted from particulars");
    assert.equal(snap.name, "PARTICULARS_SHIP", "name should be extracted from particulars");
    assert.equal(snap.draught, 6.8, "draught should be extracted from particulars");
    assert.equal(snap.loa, 125, "loa should be extracted from particulars");
    assert.equal(snap.beam, 15, "beam should be extracted from particulars");
    assert.equal(snap.vesselType, "Reefer", "vesselType should be extracted from particulars");
    assert.equal(snap.sog, 8.5);
    assert.equal(snap.latitude, 50.287);
    assert.equal(snap.longitude, -0.117);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
