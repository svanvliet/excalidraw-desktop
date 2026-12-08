//! Tauri commands for the AI agent (FR-27..FR-34). The core lane implements session commands;
//! the MCP lane implements `agent_tool_result`. TS wrappers live in `src/ipc/commands.ts`.
//!
//! AI toggle (SEC-3): the `ai` setting lives in the TS settings store, so the UI lane gates every
//! call behind it. These commands never run on their own: detection spawns only `--version` /
//! offline auth probes, and sessions start solely on an explicit `agent_start`.
use crate::agent::adapter::McpEndpoint;
use crate::agent::detect::{self, EngineInfo, ProbeEnv};
use crate::agent::events::{EngineKind, PermissionDecision, ToolCallResult, AGENT_EVENT};
use crate::agent::manager::{self, AgentManager, ManagerConfig, StartRequest};
use crate::agent::mcp::{McpServer, TauriToolSink};
use crate::error::AppError;
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineOverride {
    pub engine: EngineKind,
    pub path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStartOptions {
    pub tab_id: String,
    pub engine: EngineKind,
    pub path_override: Option<String>,
    pub use_host_config: bool,
    pub model: Option<String>,
    pub attached_folder: Option<String>,
    pub resume_id: Option<String>,
    #[serde(default)]
    pub conversation_id: Option<String>,
    /// The folder was attached mid-conversation (see `StartRequest::keep_session_cwd`).
    #[serde(default)]
    pub keep_session_cwd: bool,
    /// Copilot: MCP servers disabled in the user's settings to enable for this run.
    #[serde(default)]
    pub enable_mcp_servers: Vec<String>,
}

pub type AgentState = Arc<AgentManager>;

/// One adapter per engine kind; the manager owns each instance for a single session.
fn adapter_factory() -> manager::AdapterFactory {
    Arc::new(
        |kind| -> Option<Box<dyn crate::agent::adapter::EngineAdapter>> {
            match kind {
                EngineKind::Claude => Some(Box::new(crate::agent::claude::ClaudeAdapter::new())),
                EngineKind::Copilot => Some(Box::new(crate::agent::acp::AcpAdapter::copilot())),
                EngineKind::Codex => Some(Box::new(crate::agent::codex::CodexAdapter::new())),
            }
        },
    )
}

/// Routes manager registrations to the app-wide loopback MCP server, which `agent_start`
/// starts lazily so nothing listens until the user actually starts an agent.
struct GlobalMcp;

impl manager::McpEndpointProvider for GlobalMcp {
    fn register(&self, session_id: &str, tab_id: &str, file_roots: &[PathBuf]) -> McpEndpoint {
        match McpServer::global() {
            Some(server) => {
                let ep = server.register_session(session_id, tab_id);
                server.set_session_file_roots(session_id, file_roots.to_vec());
                ep
            }
            None => manager::UnwiredMcp.register(session_id, tab_id, file_roots),
        }
    }
    fn unregister(&self, session_id: &str) {
        if let Some(server) = McpServer::global() {
            server.unregister_session(session_id);
        }
    }
}

/// Build the managed [`AgentManager`]. Events go to the webview as `agent://event`.
///
pub fn create_manager(app: &AppHandle) -> AgentState {
    let data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("excalidraw-desktop"));
    let handle = app.clone();
    AgentManager::new(ManagerConfig {
        agent_root: manager::agent_root(&data_dir),
        adapters: adapter_factory(),
        mcp: Arc::new(GlobalMcp),
        sink: Arc::new(move |envelope| {
            if let Err(e) = handle.emit(AGENT_EVENT, &envelope) {
                log::warn!("agent: emit {AGENT_EVENT} failed: {e}");
            }
        }),
        system_prompt: manager::DEFAULT_SYSTEM_PROMPT.to_string(),
        stop_grace: manager::STOP_GRACE,
    })
}

fn non_empty_path(p: Option<String>) -> Option<PathBuf> {
    p.map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

/// Probe every engine (or the overrides given). Never spawns a model turn.
#[tauri::command]
pub async fn agent_detect(overrides: Vec<EngineOverride>) -> Result<Vec<EngineInfo>, AppError> {
    let overrides: Vec<(EngineKind, Option<PathBuf>)> = overrides
        .into_iter()
        .map(|o| (o.engine, non_empty_path(o.path)))
        .collect();
    let probe = ProbeEnv::system().await;
    let infos = detect::detect_all(&overrides, &probe).await;
    for i in &infos {
        log::info!(
            "agent: detect {:?} status={:?} version={:?} path={:?}",
            i.engine,
            i.status,
            i.version,
            i.path
        );
    }
    Ok(infos)
}

/// Start an engine session bound to a tab. Returns the app session id.
#[tauri::command]
pub async fn agent_start(
    app: AppHandle,
    state: State<'_, AgentState>,
    options: AgentStartOptions,
) -> Result<String, AppError> {
    let probe = ProbeEnv::system().await;
    let path_override = non_empty_path(options.path_override);
    let binary = detect::resolve_binary(options.engine, path_override.as_deref(), &probe)
        .await
        .ok_or_else(|| {
            AppError::Other(match &path_override {
                Some(p) => format!("{} is not an executable file", p.display()),
                None => format!(
                    "`{}` was not found. Install it or set its path in Settings.",
                    detect::binary_name(options.engine)
                ),
            })
        })?;
    let spawn_env = probe.shell.for_binary(&binary);
    let (enable_mcp_servers, additional_mcp_config) =
        if options.engine == EngineKind::Copilot && options.use_host_config {
            copilot_enabled_mcp_servers(&app, &binary, &spawn_env, options.enable_mcp_servers).await
        } else {
            (options.enable_mcp_servers, None)
        };
    McpServer::start_global(Arc::new(TauriToolSink(app.clone())))
        .await
        .map_err(|e| AppError::Other(format!("could not start the canvas tool server: {e}")))?;
    state
        .inner()
        .start(StartRequest {
            tab_id: options.tab_id,
            engine: options.engine,
            binary,
            attached_folder: non_empty_path(options.attached_folder),
            use_host_config: options.use_host_config,
            enable_mcp_servers,
            additional_mcp_config,
            model: options.model.filter(|m| !m.trim().is_empty()),
            resume_id: options.resume_id.filter(|r| !r.trim().is_empty()),
            conversation_id: options.conversation_id.filter(|c| !c.trim().is_empty()),
            keep_session_cwd: options.keep_session_cwd,
            spawn_env,
        })
        .await
        .map_err(AppError::Other)
}

/// The conversation's session folder (created if missing), shown in the panel's Folder row.
#[tauri::command]
pub async fn agent_session_folder(
    state: State<'_, AgentState>,
    tab_id: String,
    conversation_id: Option<String>,
) -> Result<String, AppError> {
    let conversation_id = conversation_id.filter(|c| !c.trim().is_empty());
    state
        .session_folder(&tab_id, conversation_id.as_deref())
        .map(|p| p.to_string_lossy().into_owned())
        .map_err(AppError::Other)
}

/// Send a user prompt. Returns the new turn id; progress arrives as `agent://event`.
#[tauri::command]
pub async fn agent_prompt(
    state: State<'_, AgentState>,
    session_id: String,
    text: String,
) -> Result<String, AppError> {
    state.prompt(&session_id, &text).map_err(AppError::Other)
}

/// Switch a running session's model (Copilot/Codex; Claude reports an error).
#[tauri::command]
pub async fn agent_set_model(
    state: State<'_, AgentState>,
    session_id: String,
    model: String,
) -> Result<(), AppError> {
    state
        .set_model(&session_id, &model)
        .map_err(AppError::Other)
}

#[tauri::command]
pub async fn agent_cancel(
    state: State<'_, AgentState>,
    session_id: String,
) -> Result<(), AppError> {
    state.cancel(&session_id).map_err(AppError::Other)
}

#[tauri::command]
pub async fn agent_permission_respond(
    state: State<'_, AgentState>,
    session_id: String,
    request_id: String,
    decision: PermissionDecision,
) -> Result<(), AppError> {
    state
        .respond_permission(&session_id, &request_id, decision)
        .map_err(AppError::Other)
}

/// Turn the conversation's "allow all" approval mode on or off (D-AI4). The change arrives as
/// an `approvalMode` event.
#[tauri::command]
pub async fn agent_set_allow_all(
    state: State<'_, AgentState>,
    session_id: String,
    allow_all: bool,
) -> Result<(), AppError> {
    state
        .set_allow_all(&session_id, allow_all)
        .map_err(AppError::Other)
}

/// Stop the session and kill the engine process tree.
const MCP_LIST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// `copilot mcp list --json` (reads config only, no model turn, no network), run in an empty
/// folder so no workspace `.mcp.json` is picked up. Stdout carries server env, so never log it.
async fn copilot_mcp_list(
    app: &AppHandle,
    binary: &std::path::Path,
    env: &[(String, String)],
) -> Result<String, String> {
    use crate::agent::acp::copilot::MCP_LIST_ARGS;
    let cwd = agent_data_root(app).join("mcp-list");
    std::fs::create_dir_all(&cwd).map_err(|e| e.to_string())?;
    let out = crate::agent::process::run_capture_in(
        binary,
        MCP_LIST_ARGS,
        env,
        MCP_LIST_TIMEOUT,
        Some(&cwd),
    )
    .await
    .map_err(|e| e.to_string())?;
    if out.code != Some(0) {
        log::warn!(
            "agent: `copilot mcp list --json` failed (code {:?}, {} stdout bytes)",
            out.code,
            out.stdout.len()
        );
        return Err(format!("exit code {:?}", out.code));
    }
    Ok(out.stdout)
}

fn agent_data_root(app: &AppHandle) -> PathBuf {
    let data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("excalidraw-desktop"));
    manager::agent_root(&data_dir)
}

/// `copilot --acp` ignores `--enable-mcp-server`, so re-add the chosen disabled servers under an
/// alias via `--additional-mcp-config=@<file>` (FR-70). Returns the names still passed as
/// `--enable-mcp-server` (those that couldn't be aliased) and the config file, if any.
async fn copilot_enabled_mcp_servers(
    app: &AppHandle,
    binary: &std::path::Path,
    env: &[(String, String)],
    names: Vec<String>,
) -> (Vec<String>, Option<PathBuf>) {
    use crate::agent::acp::copilot::{enabled_mcp_alias_config, sanitize_mcp_server_names};
    let names = sanitize_mcp_server_names(&names);
    if names.is_empty() {
        return (names, None);
    }
    let alias = match copilot_mcp_list(app, binary, env).await {
        Ok(stdout) => enabled_mcp_alias_config(&stdout, &names),
        Err(e) => {
            log::warn!("agent: couldn't list Copilot MCP servers: {e}");
            None
        }
    };
    let Some((doc, covered)) = alias else {
        return (names, None);
    };
    let file = agent_data_root(app)
        .join("mcp-enable")
        .join("enabled-mcp-servers.json");
    if let Err(e) = write_private(&file, doc.to_string().as_bytes()) {
        log::warn!("agent: couldn't write {}: {e}", file.display());
        return (names, None);
    }
    log::info!("agent: re-adding disabled MCP server(s) {covered:?} via --additional-mcp-config");
    let rest = names.into_iter().filter(|n| !covered.contains(n)).collect();
    (rest, Some(file))
}

/// Write a file readable only by the user (it may hold MCP server env/headers).
fn write_private(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)?.write_all(bytes)
}

/// MCP servers the user disabled in their Copilot settings, for Settings → AI to offer as
/// "also enable for the app" (FR-70).
#[tauri::command]
pub async fn agent_copilot_disabled_mcp_servers(
    app: AppHandle,
    path_override: Option<String>,
) -> Result<Vec<crate::agent::acp::copilot::DisabledMcpServer>, AppError> {
    use crate::agent::acp::copilot::parse_disabled_mcp_servers;
    let probe = ProbeEnv::system().await;
    let path_override = non_empty_path(path_override);
    let binary = detect::resolve_binary(EngineKind::Copilot, path_override.as_deref(), &probe)
        .await
        .ok_or_else(|| AppError::Other("GitHub Copilot CLI was not found.".into()))?;
    let env = probe.shell.for_binary(&binary);
    let stdout = copilot_mcp_list(&app, &binary, &env)
        .await
        .map_err(|e| AppError::Other(format!("couldn't list Copilot MCP servers: {e}")))?;
    let servers = parse_disabled_mcp_servers(&stdout)
        .ok_or_else(|| AppError::Other("couldn't read Copilot's MCP server list".into()))?;
    log::info!(
        "agent: copilot has {} disabled MCP server(s)",
        servers.len()
    );
    Ok(servers)
}

#[tauri::command]
pub async fn agent_stop(state: State<'_, AgentState>, session_id: String) -> Result<(), AppError> {
    state.stop(&session_id).await.map_err(AppError::Other)
}

/// Webview executor → MCP server: result of an `agent://tool-call`.
#[tauri::command]
pub async fn agent_tool_result(result: ToolCallResult) -> Result<(), AppError> {
    let server = crate::agent::mcp::McpServer::global()
        .ok_or_else(|| AppError::Other("agent MCP server is not running".into()))?;
    let call_id = result.call_id.clone();
    if !server.complete_tool_call(result) {
        // Late result after a timeout/cancel: the engine already got an error; drop it.
        log::warn!("agent_tool_result: no pending tool call {call_id}");
    }
    Ok(())
}

/// Live end-to-end smoke tests against the engines installed on this machine: the real adapter
/// factory and manager, the loopback MCP server, and a fake canvas that answers tool calls.
/// Each runs one small model turn:
/// `cargo test --lib commands::agent::live_tests -- --ignored --nocapture --test-threads=1`.
#[cfg(test)]
mod live_tests {
    use super::*;
    use crate::agent::events::{AgentEvent, StopReason, ToolCallRequest, ToolCallResult};
    use crate::agent::mcp::{McpServerOptions, ToolCallSink};
    use std::sync::Mutex;
    use std::time::Duration;

    /// Answers every tool call and records (tool, args).
    struct FakeCanvas(
        Mutex<Option<Arc<McpServer>>>,
        Mutex<Vec<String>>,
        Mutex<Vec<(String, serde_json::Value)>>,
    );

    impl ToolCallSink for FakeCanvas {
        fn emit(&self, req: &ToolCallRequest) -> Result<(), String> {
            self.1.lock().unwrap().push(req.tool.clone());
            self.2
                .lock()
                .unwrap()
                .push((req.tool.clone(), req.args.clone()));
            let text = match req.tool.as_str() {
                "list_tabs" => {
                    r#"[{"tabId":"tab-1","title":"Untitled","active":true}]"#.to_string()
                }
                _ => r#"{"ok":true,"revision":"r2","ids":["el-1"]}"#.to_string(),
            };
            let server = self.0.lock().unwrap().clone().expect("server");
            server.complete_tool_call(ToolCallResult {
                call_id: req.call_id.clone(),
                is_error: false,
                content: vec![serde_json::json!({"type":"text","text":text})],
            });
            Ok(())
        }
    }

    /// Hands out HTTP endpoints only: the stdio shim needs the app binary, not the test binary.
    struct HttpOnly(Arc<McpServer>);

    impl manager::McpEndpointProvider for HttpOnly {
        fn register(&self, session_id: &str, tab_id: &str, roots: &[PathBuf]) -> McpEndpoint {
            let ep = self.0.register_session(session_id, tab_id);
            self.0.set_session_file_roots(session_id, roots.to_vec());
            McpEndpoint {
                shim_command: vec![],
                ..ep
            }
        }
        fn unregister(&self, session_id: &str) {
            self.0.unregister_session(session_id);
        }
    }

    struct TurnRun {
        ended: Option<StopReason>,
        events: Vec<AgentEvent>,
        tools: Vec<String>,
        calls: Vec<(String, serde_json::Value)>,
        session_folder: PathBuf,
        _root: tempfile::TempDir,
    }

    async fn run_turn(engine: EngineKind, prompt: &str) -> Option<TurnRun> {
        run_turn_with(engine, prompt, &[]).await
    }

    /// Like `run_turn`, but first writes `seed` files into the session folder.
    async fn run_turn_with(
        engine: EngineKind,
        prompt: &str,
        seed: &[(&str, &[u8])],
    ) -> Option<TurnRun> {
        let probe = ProbeEnv::system().await;
        let Some(binary) = detect::resolve_binary(engine, None, &probe).await else {
            eprintln!("{engine:?} not installed; skipping");
            return None;
        };
        let canvas = Arc::new(FakeCanvas(
            Mutex::new(None),
            Mutex::new(vec![]),
            Mutex::new(vec![]),
        ));
        let server = McpServer::bind(canvas.clone(), McpServerOptions::default())
            .await
            .unwrap();
        *canvas.0.lock().unwrap() = Some(server.clone());

        let events = Arc::new(Mutex::new(Vec::<AgentEvent>::new()));
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<AgentEvent>();
        let root = tempfile::tempdir().unwrap();
        let mgr = AgentManager::new(ManagerConfig {
            agent_root: root.path().to_path_buf(),
            adapters: adapter_factory(),
            mcp: Arc::new(HttpOnly(server.clone())),
            sink: {
                let events = events.clone();
                Arc::new(move |env| {
                    eprintln!("{:?}", env.event);
                    events.lock().unwrap().push(env.event.clone());
                    let _ = tx.send(env.event);
                })
            },
            system_prompt: manager::DEFAULT_SYSTEM_PROMPT.to_string(),
            stop_grace: manager::STOP_GRACE,
        });
        let session = mgr
            .start(StartRequest {
                tab_id: "tab-1".into(),
                engine,
                binary: binary.clone(),
                attached_folder: None,
                use_host_config: false,
                enable_mcp_servers: vec![],
                additional_mcp_config: None,
                model: None,
                resume_id: None,
                conversation_id: None,
                keep_session_cwd: false,
                spawn_env: probe.shell.for_binary(&binary),
            })
            .await
            .unwrap();
        let folder = mgr.session_folder("tab-1", None).unwrap();
        for (name, bytes) in seed {
            std::fs::write(folder.join(name), bytes).unwrap();
        }
        mgr.prompt(&session, prompt).unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(180), async {
            while let Some(e) = rx.recv().await {
                match e {
                    AgentEvent::TurnEnded { stop_reason, .. } => return Some(stop_reason),
                    AgentEvent::Error { fatal: true, .. } => return None,
                    _ => {}
                }
            }
            None
        })
        .await
        .expect("turn timed out");
        mgr.stop(&session).await.unwrap();
        server.shutdown();
        let session_folder = mgr.session_folder("tab-1", None).unwrap();
        let tools = canvas.1.lock().unwrap().clone();
        let calls = canvas.2.lock().unwrap().clone();
        let events = events.lock().unwrap().clone();
        Some(TurnRun {
            ended,
            events,
            tools,
            calls,
            session_folder,
            _root: root,
        })
    }

    async fn smoke(engine: EngineKind) {
        let Some(run) = run_turn(
            engine,
            "Add one rectangle labelled Hello to the canvas using the excalidraw add_elements \
             tool, then reply with the single word done.",
        )
        .await
        else {
            return;
        };
        assert_eq!(run.ended, Some(StopReason::EndTurn));
        assert!(
            run.tools.iter().any(|t| t == "add_elements"),
            "canvas tools called: {:?}",
            run.tools
        );
        assert!(run
            .events
            .iter()
            .any(|e| matches!(e, AgentEvent::Ready { .. })));
        assert!(!run
            .events
            .iter()
            .any(|e| matches!(e, AgentEvent::PermissionRequest { .. })));
    }

    /// A file written with the engine's own edit tool lands in the session folder without an
    /// approval card.
    async fn writes_to_session_folder(engine: EngineKind) {
        let Some(run) = run_turn(
            engine,
            "Using your file-editing tool (not a shell command), create a file named hello.txt \
             in the current working directory containing exactly the text hi. Then reply with \
             the single word done.",
        )
        .await
        else {
            return;
        };
        assert_eq!(run.ended, Some(StopReason::EndTurn));
        let file = run.session_folder.join("hello.txt");
        let body = std::fs::read_to_string(&file)
            .unwrap_or_else(|e| panic!("{} not written: {e}", file.display()));
        assert_eq!(body.trim(), "hi");
        assert!(!run
            .events
            .iter()
            .any(|e| matches!(e, AgentEvent::PermissionRequest { .. })));
    }

    /// The engine places an image from the session folder via `add_image { path }`; the MCP
    /// server inlines the file, so the canvas receives base64 data and no path.
    async fn places_session_folder_image(engine: EngineKind) {
        const GIF: &[u8] = b"GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\x00\x00\x00\x00\x00!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;";
        let Some(run) = run_turn_with(
            engine,
            "There is an image file named photo.gif in your current working directory. Place it \
             on the canvas with the excalidraw add_image tool by passing path \"photo.gif\". \
             Do not read the file yourself. Then reply with the single word done.",
            &[("photo.gif", GIF)],
        )
        .await
        else {
            return;
        };
        assert_eq!(run.ended, Some(StopReason::EndTurn));
        let (_, args) = run
            .calls
            .iter()
            .find(|(t, _)| t == "add_image")
            .unwrap_or_else(|| panic!("add_image not called: {:?}", run.tools));
        assert!(args.get("path").is_none(), "{args}");
        assert_eq!(args["mimeType"], "image/gif");
        use base64::Engine as _;
        let data = base64::engine::general_purpose::STANDARD
            .decode(args["data"].as_str().unwrap())
            .unwrap();
        assert_eq!(data, GIF);
    }

    #[tokio::test]
    #[ignore = "runs a real model turn"]
    async fn live_claude_image() {
        places_session_folder_image(EngineKind::Claude).await;
    }

    #[tokio::test]
    #[ignore = "runs a real model turn"]
    async fn live_codex_image() {
        places_session_folder_image(EngineKind::Codex).await;
    }

    #[tokio::test]
    #[ignore = "runs a real model turn"]
    async fn live_copilot_image() {
        places_session_folder_image(EngineKind::Copilot).await;
    }

    #[tokio::test]
    #[ignore = "runs a real model turn"]
    async fn live_claude() {
        smoke(EngineKind::Claude).await;
    }

    #[tokio::test]
    #[ignore = "runs a real model turn"]
    async fn live_codex() {
        smoke(EngineKind::Codex).await;
    }

    #[tokio::test]
    #[ignore = "runs a real model turn"]
    async fn live_copilot() {
        smoke(EngineKind::Copilot).await;
    }

    #[tokio::test]
    #[ignore = "runs a real model turn"]
    async fn live_claude_writes() {
        writes_to_session_folder(EngineKind::Claude).await;
    }

    #[tokio::test]
    #[ignore = "runs a real model turn"]
    async fn live_codex_writes() {
        writes_to_session_folder(EngineKind::Codex).await;
    }

    #[tokio::test]
    #[ignore = "runs a real model turn"]
    async fn live_copilot_writes() {
        writes_to_session_folder(EngineKind::Copilot).await;
    }
}
