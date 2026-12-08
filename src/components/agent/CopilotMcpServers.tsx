/**
 * Settings → AI → Copilot: "Also enable these MCP servers disabled in my Copilot settings"
 * (FR-70, D-AI15). Lists servers from `copilot mcp list --json`; falls back to a free-text
 * field when the list can't be read. Applies from the next session start.
 */
import { useEffect, useState } from "react";
import type { DisabledMcpServer } from "../../agent/types";
import { agentCopilotDisabledMcpServers } from "../../ipc/commands";
import { sanitizeMcpServerNames } from "../../stores/settingsStore";
import { log } from "../../lib/logger";

const DISCOVERY_DEBOUNCE_MS = 400;

type Discovery =
  | { state: "loading" }
  | { state: "ok"; servers: DisabledMcpServer[] }
  | { state: "error" };

function parseMcpServerList(text: string): string[] {
  return sanitizeMcpServerNames(text.split(","));
}

interface Props {
  pathOverride: string;
  selected: string[];
  onChange: (names: string[]) => void;
}

export function CopilotMcpServers({ pathOverride, selected, onChange }: Props) {
  const [discovery, setDiscovery] = useState<Discovery>({ state: "loading" });
  const [draft, setDraft] = useState(selected.join(", "));

  useEffect(() => {
    let live = true;
    setDiscovery({ state: "loading" });
    const timer = setTimeout(() => {
      agentCopilotDisabledMcpServers(pathOverride.trim() || null).then(
        (servers) => live && setDiscovery({ state: "ok", servers }),
        (e) => {
          log.info("CopilotMcpServers: discovery failed", e);
          if (live) setDiscovery({ state: "error" });
        },
      );
    }, DISCOVERY_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [pathOverride]);

  useEffect(() => setDraft(selected.join(", ")), [selected]);

  const commitDraft = () => {
    const names = parseMcpServerList(draft);
    setDraft(names.join(", "));
    if (names.join(",") !== selected.join(",")) onChange(names);
  };

  const toggle = (name: string, on: boolean) =>
    onChange(on ? [...selected, name] : selected.filter((n) => n !== name));

  const servers =
    discovery.state === "ok"
      ? [
          ...discovery.servers,
          ...selected
            .filter((n) => !discovery.servers.some((s) => s.name === n))
            .map((name) => ({ name, source: null, stale: true })),
        ]
      : [];

  return (
    <div className="ai-engine__mcps" data-testid="ai-copilot-mcps">
      <span className="settings__row-text">
        <strong>Also enable these MCP servers disabled in my Copilot settings</strong>
        <span className="settings__hint">
          For this app&apos;s Copilot sessions only — your Copilot settings aren&apos;t changed.
          Applies to the next conversation you start.
        </span>
      </span>
      {discovery.state === "loading" ? (
        <span className="settings__hint" data-testid="ai-copilot-mcps-loading">
          Reading your Copilot MCP servers…
        </span>
      ) : discovery.state === "ok" ? (
        servers.length === 0 ? (
          <span className="settings__hint" data-testid="ai-copilot-mcps-none">
            None of your Copilot MCP servers are disabled.
          </span>
        ) : (
          <ul className="ai-engine__mcp-list">
            {servers.map((s) => (
              <li key={s.name}>
                <label className="ai-engine__mcp">
                  <input
                    type="checkbox"
                    checked={selected.includes(s.name)}
                    onChange={(e) => toggle(s.name, e.target.checked)}
                    data-testid={`ai-copilot-mcp-${s.name}`}
                  />
                  <code className="ai-engine__cmd">{s.name}</code>
                  {"stale" in s ? (
                    <span className="settings__hint">not disabled anymore</span>
                  ) : s.source ? (
                    <span className="settings__hint">{s.source}</span>
                  ) : null}
                </label>
              </li>
            ))}
          </ul>
        )
      ) : (
        <label className="settings__field">
          <span>Server names, comma-separated</span>
          <input
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitDraft}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitDraft();
            }}
            placeholder="e.g. workiq"
            data-testid="ai-copilot-mcps-text"
          />
        </label>
      )}
    </div>
  );
}
