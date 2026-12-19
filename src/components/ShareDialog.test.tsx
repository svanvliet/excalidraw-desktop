import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { CollabStartArgs, CollabStatus } from "../ipc/commands";

const ipc = vi.hoisted(() => ({
  collabStart: vi.fn<(args: CollabStartArgs) => Promise<CollabStatus>>(),
  collabStop: vi.fn<() => Promise<CollabStatus>>(),
  collabRemovePeer: vi.fn<(id: string) => Promise<void>>(),
  collabSetRole: vi.fn<(id: string, role: "editor" | "viewer") => Promise<void>>(),
}));
vi.mock("../ipc/commands", async (orig) => {
  const actual = await orig<typeof import("../ipc/commands")>();
  return {
    ...actual,
    collabStart: (a: CollabStartArgs) => ipc.collabStart(a),
    collabStop: () => ipc.collabStop(),
    collabRemovePeer: (id: string) => ipc.collabRemovePeer(id),
    collabSetRole: (id: string, role: "editor" | "viewer") => ipc.collabSetRole(id, role),
  };
});

import { COLLAB_STATUS_OFF } from "../ipc/commands";
import { ShareDialog } from "./ShareDialog";
import { useCollabStore, __resetCollabStoreForTests } from "../stores/collabStore";
import { useSettingsStore, __resetSettingsForTests } from "../stores/settingsStore";

function status(over: Partial<CollabStatus> = {}): CollabStatus {
  return {
    running: true,
    roomId: "0123456789abcdef0123",
    localPort: 4780,
    localBase: "http://127.0.0.1:4780",
    hostToken: null,
    publicBase: null,
    tunnel: { mode: "auto", state: "starting", error: null },
    peerCount: 1,
    ...over,
  };
}

function hostSession(over: Partial<CollabStatus> = {}) {
  const s = status(over);
  useCollabStore.setState({
    status: s,
    session: {
      role: "host",
      tabId: "t1",
      roomId: "0123456789abcdef0123",
      key: "AAAAAAAAAAAAAAAAAAAAAA",
      publicBase: s.publicBase,
    },
  });
}

function renderDialog(props: Partial<Parameters<typeof ShareDialog>[0]> = {}) {
  const p = { open: true, onClose: vi.fn(), tabId: "t1", onOpenSettings: vi.fn(), ...props };
  render(<ShareDialog {...p} />);
  return p;
}

describe("ShareDialog", () => {
  beforeEach(() => {
    __resetCollabStoreForTests();
    __resetSettingsForTests();
    ipc.collabStart.mockReset();
    ipc.collabStop.mockReset().mockResolvedValue(COLLAB_STATUS_OFF);
  });

  it("with collab off, explains and routes to Settings without starting anything", () => {
    const p = renderDialog();
    expect(screen.getByTestId("share-disabled")).toBeInTheDocument();
    expect(screen.queryByTestId("share-start")).toBeNull();
    fireEvent.click(screen.getByTestId("share-open-settings"));
    expect(p.onClose).toHaveBeenCalled();
    expect(p.onOpenSettings).toHaveBeenCalled();
    expect(ipc.collabStart).not.toHaveBeenCalled();
  });

  it("Start session calls collab_start for the active tab", async () => {
    useSettingsStore.setState({ collab: true });
    ipc.collabStart.mockImplementation(async (a) => status({ roomId: a.roomId }));
    renderDialog();
    fireEvent.click(screen.getByTestId("share-start"));
    await waitFor(() => expect(screen.getByTestId("share-status")).toBeInTheDocument());
    expect(ipc.collabStart).toHaveBeenCalledTimes(1);
    expect(useCollabStore.getState().session?.tabId).toBe("t1");
  });

  it("blocks Start in manual mode without a URL", () => {
    useSettingsStore.setState({ collab: true, collabTunnelMode: "manual", collabManualUrl: "" });
    renderDialog();
    expect(screen.getByTestId("share-start")).toBeDisabled();
  });

  it("shows the share link, local link, peer count, and copies to clipboard", async () => {
    useSettingsStore.setState({ collab: true });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    hostSession({
      publicBase: "https://abc-4780.usw3.devtunnels.ms",
      tunnel: { mode: "auto", state: "ready", error: null },
      peerCount: 3,
    });
    renderDialog({
      peers: [
        {
          clientId: "a",
          username: "Ann",
          isHost: false,
          role: "editor",
          requestedEdit: false,
          userState: "active",
        },
        {
          clientId: "b",
          username: "Bob",
          isHost: false,
          role: "editor",
          requestedEdit: false,
          userState: "idle",
        },
      ],
    });
    const link = screen.getByTestId<HTMLInputElement>("share-link");
    expect(link.value).toBe(
      "https://abc-4780.usw3.devtunnels.ms/#room=0123456789abcdef0123,AAAAAAAAAAAAAAAAAAAAAA",
    );
    expect(screen.getByTestId<HTMLInputElement>("share-local-link").value).toBe(
      "http://127.0.0.1:4780/#room=0123456789abcdef0123,AAAAAAAAAAAAAAAAAAAAAA",
    );
    expect(screen.getByTestId("share-peer-count")).toHaveTextContent("3");
    fireEvent.click(screen.getByTestId("share-link-copy"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(link.value));
    expect(await screen.findByText("Copied")).toBeInTheDocument();
  });

  it("lists participants and removes one via collab_remove_peer", async () => {
    useSettingsStore.setState({ collab: true });
    ipc.collabRemovePeer.mockResolvedValue(undefined);
    hostSession({ tunnel: { mode: "auto", state: "ready", error: null } });
    renderDialog({
      selfName: "Scott",
      peers: [
        {
          clientId: "c1",
          username: "Ann",
          isHost: false,
          role: "editor",
          requestedEdit: false,
          userState: "active",
        },
      ],
    });
    expect(screen.getByTestId("participants")).toHaveTextContent(/Scott.*you · host.*Ann/);
    fireEvent.click(screen.getByRole("button", { name: "Remove Ann" }));
    await waitFor(() => expect(ipc.collabRemovePeer).toHaveBeenCalledWith("c1"));
  });

  it("host toggles roles and answers edit requests", async () => {
    useSettingsStore.setState({ collab: true });
    ipc.collabSetRole.mockResolvedValue(undefined);
    hostSession({ tunnel: { mode: "auto", state: "ready", error: null } });
    const onDenyEdit = vi.fn();
    const peer = { isHost: false, requestedEdit: false, userState: "active" } as const;
    renderDialog({
      onDenyEdit,
      peers: [
        { ...peer, clientId: "e1", username: "Ed", role: "editor" },
        { ...peer, clientId: "v1", username: "Vi", role: "viewer", requestedEdit: true },
      ],
    });
    expect(screen.getByText("wants to edit")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Make Ed a viewer" }));
    await waitFor(() => expect(ipc.collabSetRole).toHaveBeenCalledWith("e1", "viewer"));
    fireEvent.click(screen.getByRole("button", { name: "Let Vi edit" }));
    await waitFor(() => expect(ipc.collabSetRole).toHaveBeenCalledWith("v1", "editor"));
    fireEvent.click(screen.getByRole("button", { name: "Decline Vi's request" }));
    expect(onDenyEdit).toHaveBeenCalledWith("v1");
  });

  it("on another tab, offers to go to the shared tab or share this one instead", async () => {
    useSettingsStore.setState({ collab: true });
    ipc.collabStop.mockResolvedValue(status({ running: false }));
    ipc.collabStart.mockResolvedValue(status());
    hostSession();
    const onGoToSessionTab = vi.fn();
    const p = renderDialog({ tabId: "t2", sessionTabLabel: "plan.excalidraw", onGoToSessionTab });
    expect(screen.getByTestId("share-other-tab")).toHaveTextContent(
      "You’re sharing plan.excalidraw",
    );
    expect(screen.queryByTestId("share-link")).toBeNull();
    fireEvent.click(screen.getByTestId("share-go-to-tab"));
    expect(p.onClose).toHaveBeenCalled();
    expect(onGoToSessionTab).toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("share-switch-tab"));
    await waitFor(() => expect(ipc.collabStart).toHaveBeenCalled());
    expect(ipc.collabStop).toHaveBeenCalled();
    await waitFor(() => expect(useCollabStore.getState().session?.tabId).toBe("t2"));
  });

  it.each([
    ["devtunnel_not_installed", "brew install --cask devtunnel"],
    ["devtunnel_not_logged_in", "devtunnel user login"],
    ["devtunnel_taken_over", "took over the tunnel"],
    ["devtunnel_failed: port taken", "port taken"],
  ])("shows actionable help for %s", (error, expected) => {
    useSettingsStore.setState({ collab: true });
    hostSession({ tunnel: { mode: "auto", state: "error", error } });
    renderDialog();
    expect(screen.getByTestId("share-tunnel-error")).toHaveTextContent(expected);
    expect(screen.queryByTestId("share-link")).toBeNull();
    // Local link still offered as a fallback.
    expect(screen.getByTestId("share-local-link")).toBeInTheDocument();
  });

  it("Stop session calls collab_stop", async () => {
    useSettingsStore.setState({ collab: true });
    hostSession();
    renderDialog();
    fireEvent.click(screen.getByTestId("share-stop"));
    await waitFor(() => expect(ipc.collabStop).toHaveBeenCalledTimes(1));
    expect(useCollabStore.getState().session).toBeNull();
  });

  it("Escape and backdrop close; dialog body does not", () => {
    const p = renderDialog();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(p.onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Live collaboration"));
    expect(p.onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("share-backdrop"));
    expect(p.onClose).toHaveBeenCalledTimes(2);
  });
});
