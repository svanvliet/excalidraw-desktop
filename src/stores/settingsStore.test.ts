import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@tauri-apps/plugin-store", () => {
  // Path-keyed so tests can talk to the same underlying "file" the store
  // module is using. Mirrors plugin-store's per-path singleton semantics.
  const byPath = new Map<string, Map<string, unknown>>();
  class FakeStore {
    private data: Map<string, unknown>;
    constructor(path: string) {
      let bucket = byPath.get(path);
      if (!bucket) {
        bucket = new Map();
        byPath.set(path, bucket);
      }
      this.data = bucket;
    }
    async get<T>(key: string): Promise<T | undefined> {
      return this.data.get(key) as T | undefined;
    }
    async set(key: string, value: unknown): Promise<void> {
      this.data.set(key, value);
    }
    async save(): Promise<void> {}
  }
  return { LazyStore: FakeStore };
});

import { useSettingsStore, __resetSettingsForTests, sanitize } from "./settingsStore";
import { LazyStore } from "@tauri-apps/plugin-store";

describe("settingsStore", () => {
  beforeEach(async () => {
    __resetSettingsForTests();
    // Wipe the path-keyed fake store between tests so persisted writes
    // from a prior test don't leak in.
    const wipe = new LazyStore("settings.json");
    await wipe.set("settings", undefined);
    await wipe.save();
  });

  it("every online toggle defaults to false on a fresh install", () => {
    const s = useSettingsStore.getState();
    // The privacy invariant. If this test breaks, the app is no longer
    // offline-by-default — DO NOT just update the assertion.
    expect(s.collab).toBe(false);
    expect(s.library).toBe(false);
    expect(s.ai).toBe(false);
    expect("openAiKey" in s).toBe(false);
    expect(s.aiEngines.copilot).toEqual({
      enabled: true,
      pathOverride: "",
      useHostConfig: true,
      model: "",
      enableMcpServers: [],
    });
    expect(s.aiDefaultEngine).toBe("copilot");
    expect(s.aiDisclosureAccepted).toEqual({ copilot: false, claude: false, codex: false });
    expect(s.loaded).toBe(false);
    expect(s.collabDisplayName).toBe("");
    expect(s.collabTunnelMode).toBe("auto");
    expect(s.collabManualUrl).toBe("");
    expect(s.collabPort).toBe(4780);
    // Not "on": update checks wait for explicit consent.
    expect(s.autoUpdate).toBeNull();
  });

  it("setAutoUpdate persists consent, and junk on disk means 'not asked'", async () => {
    await useSettingsStore.getState().load();
    await useSettingsStore.getState().setAutoUpdate(false);
    useSettingsStore.setState({ autoUpdate: null, loaded: false });
    await useSettingsStore.getState().load();
    expect(useSettingsStore.getState().autoUpdate).toBe(false);
    expect(sanitize({ autoUpdate: "yes" }).autoUpdate).toBeNull();
    expect(sanitize({ autoUpdate: true }).autoUpdate).toBe(true);
    expect(sanitize({}).autosave).toBe(true);
    expect(sanitize({ autosave: false }).autosave).toBe(false);
  });

  it("remembers the open panel-strip row across reloads and the strip store follows (FR-63)", async () => {
    const { usePanelStripStore } = await import("./panelStripStore");
    await useSettingsStore.getState().load();
    usePanelStripStore.getState().toggle("style");
    expect(useSettingsStore.getState().panelStripOpen).toBe("style");
    useSettingsStore.setState({ panelStripOpen: null, loaded: false });
    expect(usePanelStripStore.getState().open).toBeNull();
    await useSettingsStore.getState().load();
    expect(usePanelStripStore.getState().open).toBe("style");
    expect(sanitize({ panelStripOpen: "../x" }).panelStripOpen).toBeNull();
    expect(sanitize({ panelStripOpen: 3 }).panelStripOpen).toBeNull();
  });

  it("remembers the last default-sidebar tab across reloads (FR-68)", async () => {
    await useSettingsStore.getState().load();
    await useSettingsStore.getState().setSidebarTab("components");
    useSettingsStore.setState({ sidebarTab: null, loaded: false });
    await useSettingsStore.getState().load();
    expect(useSettingsStore.getState().sidebarTab).toBe("components");
    expect(sanitize({ sidebarTab: "../x" }).sidebarTab).toBeNull();
  });

  it("load() marks loaded=true even when the store has no prior data", async () => {
    await useSettingsStore.getState().load();
    const s = useSettingsStore.getState();
    expect(s.loaded).toBe(true);
    expect(s.collab).toBe(false);
  });

  it("setFlag flips a single online feature and persists it across reloads", async () => {
    await useSettingsStore.getState().load();
    await useSettingsStore.getState().setFlag("collab", true);
    expect(useSettingsStore.getState().collab).toBe(true);
    // Simulate relaunch: drop in-memory state, then load again.
    useSettingsStore.setState({ collab: false, loaded: false });
    await useSettingsStore.getState().load();
    expect(useSettingsStore.getState().collab).toBe(true);
  });

  it("persists per-engine AI settings, default engine and disclosure acceptance", async () => {
    await useSettingsStore.getState().load();
    const st = useSettingsStore.getState();
    await st.setEngineSettings("claude", { pathOverride: "/opt/claude", useHostConfig: false });
    await st.setEngineSettings("copilot", {
      enableMcpServers: [" workiq ", "workiq", "--allow-all", "two words", "a=b", ""],
    });
    await st.setDefaultEngine("codex");
    await st.acceptAiDisclosure("claude");
    expect(useSettingsStore.getState().ai).toBe(false);
    __resetSettingsForTests();
    await useSettingsStore.getState().load();
    const s = useSettingsStore.getState();
    expect(s.aiEngines.claude).toEqual({
      enabled: true,
      pathOverride: "/opt/claude",
      useHostConfig: false,
      model: "",
      enableMcpServers: [],
    });
    expect(s.aiEngines.copilot.pathOverride).toBe("");
    expect(s.aiEngines.copilot.enableMcpServers).toEqual(["workiq"]);
    expect(s.aiDefaultEngine).toBe("codex");
    expect(s.aiDisclosureAccepted).toEqual({ copilot: false, claude: true, codex: false });
  });

  it("migration: drops a legacy openAiKey on load and rewrites settings.json without it (SEC-3)", async () => {
    const direct = new LazyStore("settings.json");
    await direct.set("settings", { ai: true, library: true, openAiKey: "sk-legacy-secret" });
    await useSettingsStore.getState().load();
    const s = useSettingsStore.getState();
    expect(s.ai).toBe(true);
    expect(s.library).toBe(true);
    expect("openAiKey" in s).toBe(false);
    const persisted = await direct.get<Record<string, unknown>>("settings");
    expect(persisted).not.toHaveProperty("openAiKey");
    expect(JSON.stringify(persisted)).not.toContain("sk-legacy-secret");
    expect(persisted?.ai).toBe(true);
  });

  it("sanitize coerces malformed AI settings", () => {
    const s = sanitize({
      aiEngines: {
        copilot: { enabled: "yes", pathOverride: 3, model: "gpt-x", enableMcpServers: "workiq" },
        claude: { enableMcpServers: [3, "-x", "ok.v2", "line\nbreak", ...Array(40).fill("s")] },
        codex: null,
      },
      aiDefaultEngine: "chatgpt",
      aiDisclosureAccepted: { copilot: "true", claude: true },
    });
    expect(s.aiEngines.copilot).toEqual({
      enabled: true,
      pathOverride: "",
      useHostConfig: true,
      model: "gpt-x",
      enableMcpServers: [],
    });
    expect(s.aiEngines.claude.enableMcpServers).toEqual(["ok.v2", "s"]);
    expect(s.aiEngines.codex.enabled).toBe(true);
    expect(s.aiDefaultEngine).toBe("copilot");
    expect(s.aiDisclosureAccepted).toEqual({ copilot: false, claude: true, codex: false });
  });

  it("resetAll restores defaults and persists the reset", async () => {
    await useSettingsStore.getState().load();
    await useSettingsStore.getState().setFlag("library", true);
    await useSettingsStore.getState().acceptAiDisclosure("codex");
    await useSettingsStore.getState().resetAll();
    expect(useSettingsStore.getState().library).toBe(false);
    expect(useSettingsStore.getState().aiDisclosureAccepted.codex).toBe(false);
    // Reload check.
    useSettingsStore.setState({ library: true, loaded: false });
    await useSettingsStore.getState().load();
    expect(useSettingsStore.getState().library).toBe(false);
  });

  it("sanitize ignores wrong-typed persisted values", async () => {
    // Seed the fake store with garbage and confirm we fall back to defaults
    // for each malformed field.
    const { LazyStore } = await import("@tauri-apps/plugin-store");
    const direct = new LazyStore("settings.json");
    await direct.set("settings", {
      collab: "yes" as unknown as boolean,
      library: null as unknown as boolean,
      ai: 1 as unknown as boolean,
      collabTunnelMode: "cloud",
      collabManualUrl: "ftp://example.com",
      collabPort: 80,
    });
    await direct.save();
    // Re-construct the store so we pick up the same shared fake.
    useSettingsStore.setState({ loaded: false });
    await useSettingsStore.getState().load();
    const s = useSettingsStore.getState();
    expect(s.collab).toBe(false);
    expect(s.library).toBe(false);
    expect(s.ai).toBe(false);
    expect(s.collabTunnelMode).toBe("auto");
    expect(s.collabManualUrl).toBe("");
    expect(s.collabPort).toBe(4780);
  });

  it("drops the legacy firebaseConfig key on load and on the next persist", async () => {
    const direct = new LazyStore("settings.json");
    await direct.set("settings", { collab: true, firebaseConfig: '{"apiKey":"x"}' });
    await useSettingsStore.getState().load();
    expect(useSettingsStore.getState().collab).toBe(true);
    expect("firebaseConfig" in useSettingsStore.getState()).toBe(false);
    await useSettingsStore.getState().setFlag("ai", true);
    const persisted = await direct.get<Record<string, unknown>>("settings");
    expect(persisted).not.toHaveProperty("firebaseConfig");
    expect(persisted?.ai).toBe(true);
  });

  it("setCollab persists valid collab preferences across reloads", async () => {
    await useSettingsStore.getState().load();
    const { setCollab } = useSettingsStore.getState();
    await setCollab("collabDisplayName", "Ada");
    await setCollab("collabTunnelMode", "manual");
    await setCollab("collabManualUrl", "https://my-tunnel.example.com");
    await setCollab("collabPort", 5000);
    useSettingsStore.setState({ collabPort: 1, collabDisplayName: "", loaded: false });
    await useSettingsStore.getState().load();
    const s = useSettingsStore.getState();
    expect(s.collabDisplayName).toBe("Ada");
    expect(s.collabTunnelMode).toBe("manual");
    expect(s.collabManualUrl).toBe("https://my-tunnel.example.com");
    expect(s.collabPort).toBe(5000);
  });

  it("sanitize validates port range/integers and http(s) URLs", () => {
    expect(sanitize({ collabPort: 1023 }).collabPort).toBe(4780);
    expect(sanitize({ collabPort: 65536 }).collabPort).toBe(4780);
    expect(sanitize({ collabPort: 5000.5 }).collabPort).toBe(4780);
    expect(sanitize({ collabPort: 65535 }).collabPort).toBe(65535);
    expect(sanitize({ collabManualUrl: "http://x.test" }).collabManualUrl).toBe("http://x.test");
    expect(sanitize({ collabManualUrl: "javascript:alert(1)" }).collabManualUrl).toBe("");
    expect(sanitize({ collabManualUrl: "not a url" }).collabManualUrl).toBe("");
  });
});
