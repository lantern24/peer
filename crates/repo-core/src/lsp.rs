//! A small read-only stdio LSP client. Source coordinates are always UTF-16.
use crate::navigation::{LanguageServer, NavigationError};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Weak,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    sync::{mpsc, oneshot, Mutex as AsyncMutex},
};

type Reply = Result<Value, NavigationError>;
#[derive(Clone, Copy, Default)]
struct AnalysisStatus {
    quiescent: Option<bool>,
    revision: u64,
}
struct Inner {
    sender: mpsc::UnboundedSender<Value>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Reply>>>,
    child: AsyncMutex<Child>,
    sequence: AtomicU64,
    failed: AtomicBool,
    stderr: Mutex<String>,
    analysis: tokio::sync::watch::Sender<AnalysisStatus>,
}
impl Drop for Inner {
    fn drop(&mut self) {
        let _ = self.child.get_mut().start_kill();
    }
}
#[derive(Clone)]
pub(crate) struct Client {
    inner: Arc<Inner>,
    require_analysis_status: bool,
    pub capabilities: Value,
}
struct Pending {
    inner: Weak<Inner>,
    id: u64,
}
impl Drop for Pending {
    fn drop(&mut self) {
        if let Some(inner) = self.inner.upgrade() {
            if inner.pending.lock().remove(&self.id).is_some() {
                let _ = inner.sender.send(
                    json!({"jsonrpc":"2.0", "method":"$/cancelRequest", "params":{"id":self.id}}),
                );
            }
        }
    }
}
pub(crate) fn uri(path: &Path) -> Result<String, NavigationError> {
    url::Url::from_file_path(path)
        .map(|url| url.to_string())
        .map_err(|_| NavigationError::new("missingSource", "Invalid source path"))
}
pub(crate) fn file_path(uri: &str) -> Result<std::path::PathBuf, NavigationError> {
    url::Url::parse(uri)
        .ok()
        .filter(|url| url.scheme() == "file")
        .and_then(|url| url.to_file_path().ok())
        .ok_or_else(|| {
            NavigationError::new(
                "missingSource",
                "The language server returned a non-local source document",
            )
        })
}
fn configuration(settings: &Value, section: Option<&str>) -> Value {
    let Some(section) = section.filter(|s| !s.is_empty()) else {
        return settings.clone();
    };
    if let Some(value) = settings.get(section) {
        return value.clone();
    }
    section
        .split('.')
        .try_fold(settings, |value, part| value.get(part))
        .cloned()
        .unwrap_or(Value::Null)
}

// GUI launchers on macOS and Linux often omit the user's terminal environment.
// Recover PATH and Go workspace paths once, only for language-server children;
// never mutate the multithreaded app's environment.
#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
struct ShellEnv {
    path: std::ffi::OsString,
    gopath: Option<std::ffi::OsString>,
    gomodcache: Option<std::ffi::OsString>,
}

#[cfg(unix)]
fn is_go_server(config: &LanguageServer) -> bool {
    config
        .languages
        .values()
        .any(|language| language.eq_ignore_ascii_case("go"))
}

#[cfg(unix)]
fn needs_login_shell_env(config: &LanguageServer) -> bool {
    if !config.env.contains_key("PATH") {
        return true;
    }
    is_go_server(config)
        && ((!config.env.contains_key("GOPATH") && std::env::var_os("GOPATH").is_none())
            || (!config.env.contains_key("GOMODCACHE") && std::env::var_os("GOMODCACHE").is_none()))
}

#[cfg(unix)]
fn default_login_shell() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "/bin/zsh"
    }
    #[cfg(not(target_os = "macos"))]
    {
        if Path::new("/bin/bash").is_file() {
            "/bin/bash"
        } else {
            "/bin/sh"
        }
    }
}

#[cfg(unix)]
fn shell_env_probe(shell: &Path) -> &'static [u8] {
    match shell.file_name().and_then(|name| name.to_str()) {
        // Assign optional variables in `if (...) then ... endif` blocks (csh
        // expands single-line `if` bodies even when false) before a single
        // printf so interactive prompts cannot interleave inside the frame.
        Some("csh" | "tcsh") => concat!(
            "set _peer_p = \"\"\n",
            "if ($?PATH) then\nset _peer_p = \"$PATH\"\nendif\n",
            "set _peer_gp = \"\"\n",
            "if ($?GOPATH) then\nset _peer_gp = \"$GOPATH\"\nendif\n",
            "set _peer_mc = \"\"\n",
            "if ($?GOMODCACHE) then\nset _peer_mc = \"$GOMODCACHE\"\nendif\n",
            "printf '\\0PEER_ENV\\0PATH\\0%s\\0GOPATH\\0%s\\0GOMODCACHE\\0%s\\0PEER_END\\0' \"$_peer_p\" \"$_peer_gp\" \"$_peer_mc\"\n",
            "exit\n",
        )
        .as_bytes(),
        Some("fish") => concat!(
            "begin; printf '\\0PEER_ENV\\0'; ",
            "if set -q PATH; printf 'PATH\\0%s\\0' (string join : -- $PATH); end; ",
            "if set -q GOPATH; printf 'GOPATH\\0%s\\0' (string join : -- $GOPATH); end; ",
            "if set -q GOMODCACHE; printf 'GOMODCACHE\\0%s\\0' (string join : -- $GOMODCACHE); end; ",
            "printf 'PEER_END\\0'; end\n",
            "exit\n",
        )
        .as_bytes(),
        _ => b"printf '\\0PEER_ENV\\0PATH\\0%s\\0GOPATH\\0%s\\0GOMODCACHE\\0%s\\0PEER_END\\0' \"${PATH-}\" \"${GOPATH-}\" \"${GOMODCACHE-}\"\nexit\n",
    }
}

#[cfg(unix)]
fn is_system_path_dir(path: &Path) -> bool {
    matches!(
        path.to_str(),
        Some(
            "/usr/local/sbin"
                | "/usr/local/bin"
                | "/usr/sbin"
                | "/usr/bin"
                | "/sbin"
                | "/bin"
                | "/usr/games"
                | "/usr/local/games"
                | "/snap/bin"
        )
    )
}

#[cfg(unix)]
fn merge_paths(
    inherited: Option<&std::ffi::OsStr>,
    shell_path: &std::ffi::OsStr,
) -> std::ffi::OsString {
    use std::collections::HashSet;

    let mut merged = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |dir: std::path::PathBuf| {
        if !dir.as_os_str().is_empty() && seen.insert(dir.clone()) {
            merged.push(dir);
        }
    };
    let inherited_dirs: Vec<_> = inherited
        .map(|path| std::env::split_paths(path).collect())
        .unwrap_or_default();
    // Keep session-specific inherited directories (active terminal toolchains,
    // CI setups) ahead of the default login shell, while letting login-shell
    // user directories take precedence over bare OS system directories.
    for dir in &inherited_dirs {
        if !is_system_path_dir(dir) {
            push(dir.clone());
        }
    }
    for dir in std::env::split_paths(shell_path) {
        push(dir);
    }
    for dir in inherited_dirs {
        push(dir);
    }
    std::env::join_paths(merged).unwrap_or_else(|_| shell_path.to_os_string())
}

#[cfg(unix)]
fn resolved_shell_overrides(
    config: &LanguageServer,
    shell: &ShellEnv,
    inherited_path: Option<&std::ffi::OsStr>,
    inherited_gopath: Option<&std::ffi::OsStr>,
    inherited_gomodcache: Option<&std::ffi::OsStr>,
) -> Vec<(&'static str, std::ffi::OsString)> {
    let mut env = Vec::new();
    if !config.env.contains_key("PATH") {
        env.push(("PATH", merge_paths(inherited_path, &shell.path)));
    }
    if is_go_server(config) {
        if !config.env.contains_key("GOPATH") && inherited_gopath.is_none() {
            if let Some(gopath) = &shell.gopath {
                env.push(("GOPATH", gopath.clone()));
            }
        }
        if !config.env.contains_key("GOMODCACHE") && inherited_gomodcache.is_none() {
            if let Some(gomodcache) = &shell.gomodcache {
                env.push(("GOMODCACHE", gomodcache.clone()));
            }
        }
    }
    env
}

#[cfg(unix)]
async fn parse_shell_env<R: tokio::io::AsyncBufRead + Unpin>(
    output: &mut R,
    limit: u64,
) -> std::io::Result<ShellEnv> {
    use std::{ffi::OsString, io, os::unix::ffi::OsStringExt};

    enum EnvKey {
        Path,
        Gopath,
        Gomodcache,
    }

    async fn read_field<R: tokio::io::AsyncBufRead + Unpin>(
        output: &mut R,
        limit: u64,
        consumed: &mut u64,
        field: &mut Vec<u8>,
    ) -> io::Result<()> {
        field.clear();
        *consumed += output.read_until(0, field).await? as u64;
        if *consumed > limit {
            return Err(io::Error::other("Shell startup output exceeded 64 KiB"));
        }
        if field.pop() != Some(0) {
            return Err(io::Error::other(
                "Login shell did not return complete environment",
            ));
        }
        Ok(())
    }

    let mut field = Vec::new();
    let mut consumed = 0;
    loop {
        read_field(output, limit, &mut consumed, &mut field).await?;
        if field == b"PEER_ENV" {
            break;
        }
    }

    let mut path = None;
    let mut gopath = None;
    let mut gomodcache = None;
    loop {
        read_field(output, limit, &mut consumed, &mut field).await?;
        if field == b"PEER_END" {
            break;
        }
        let key = match field.as_slice() {
            b"PATH" => EnvKey::Path,
            b"GOPATH" => EnvKey::Gopath,
            b"GOMODCACHE" => EnvKey::Gomodcache,
            _ => {
                return Err(io::Error::other(
                    "Login shell returned unexpected environment key",
                ));
            }
        };
        read_field(output, limit, &mut consumed, &mut field).await?;
        let value = (!field.is_empty()).then(|| OsString::from_vec(std::mem::take(&mut field)));
        match key {
            EnvKey::Path => path = value,
            EnvKey::Gopath => gopath = value,
            EnvKey::Gomodcache => gomodcache = value,
        }
    }

    let path = path.ok_or_else(|| io::Error::other("Login shell did not return PATH"))?;
    Ok(ShellEnv {
        path,
        gopath,
        gomodcache,
    })
}

#[cfg(unix)]
async fn login_shell_env() -> Option<&'static ShellEnv> {
    static ENV: tokio::sync::OnceCell<Option<ShellEnv>> = tokio::sync::OnceCell::const_new();
    ENV.get_or_init(|| async {
        match read_login_shell_env().await {
            Ok(env) => Some(env),
            Err(error) => {
                eprintln!(
                    "Cannot read login-shell environment: {error}; using inherited environment"
                );
                None
            }
        }
    })
    .await
    .as_ref()
}

#[cfg(unix)]
fn detach_controlling_tty(command: &mut Command) {
    extern "C" {
        fn setsid() -> std::ffi::c_int;
    }
    // SAFETY: `setsid` is POSIX async-signal-safe and performs no allocations
    // or Rust runtime calls after fork. Detaching from any controlling TTY
    // prevents interactive shells from reading `/dev/tty` or stopping on
    // SIGTTIN/SIGTTOU when Peer is launched from a terminal.
    unsafe {
        command.pre_exec(|| {
            if setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

#[cfg(unix)]
async fn read_login_shell_env() -> std::io::Result<ShellEnv> {
    use std::{ffi::OsString, io};

    const LIMIT: u64 = 64 * 1024;
    let shell = std::env::var_os("SHELL")
        .filter(|shell| !shell.is_empty())
        .unwrap_or_else(|| default_login_shell().into());
    // A leading '-' selects login mode without tcsh's standalone-only -l flag.
    let mut login_name = OsString::from("-");
    login_name.push(Path::new(&shell).file_name().unwrap_or(shell.as_os_str()));
    let mut command = Command::new(&shell);
    command
        .arg0(login_name)
        .arg("-i")
        // Do not run shell startup files in the repository being inspected.
        .current_dir(
            std::env::var_os("HOME")
                .filter(|home| !home.is_empty())
                .unwrap_or_else(|| "/".into()),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    detach_controlling_tty(&mut command);
    let mut child = command.spawn()?;
    let probe = shell_env_probe(Path::new(&shell));
    let result = tokio::time::timeout(Duration::from_secs(5), async {
        // tcsh's -c disables interactive startup state even with -i.
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("Missing shell stdin"))?;
        stdin.write_all(probe).await?;
        drop(stdin);
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("Missing shell stdout"))?;
        let mut output = BufReader::new(stdout.take(LIMIT + 1));
        // A startup background job may retain stdout after the shell exits.
        // Read through the complete NUL frame, not through pipe EOF.
        let env = parse_shell_env(&mut output, LIMIT).await?;
        let status = child.wait().await?;
        if !status.success() {
            return Err(io::Error::other(format!(
                "Login shell exited with {status}"
            )));
        }
        Ok(env)
    })
    .await
    .unwrap_or_else(|_| {
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "Login-shell environment discovery timed out",
        ))
    });
    if result.is_err() {
        // kill() also reaps the shell on timeout or excessive startup output.
        let _ = child.kill().await;
    }
    result
}

impl Client {
    pub async fn start(config: &LanguageServer, root: &Path) -> Result<Self, NavigationError> {
        let mut command = Command::new(&config.executable);
        #[cfg(unix)]
        if needs_login_shell_env(config) {
            if let Some(shell) = login_shell_env().await {
                let inherited_path = std::env::var_os("PATH");
                let inherited_gopath = std::env::var_os("GOPATH");
                let inherited_gomodcache = std::env::var_os("GOMODCACHE");
                for (key, value) in resolved_shell_overrides(
                    config,
                    shell,
                    inherited_path.as_deref(),
                    inherited_gopath.as_deref(),
                    inherited_gomodcache.as_deref(),
                ) {
                    command.env(key, value);
                }
            }
        }
        command
            .args(&config.args)
            .envs(&config.env)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = command.spawn().map_err(|error| NavigationError::new("missingServer", format!(
            "Cannot start {} ({}): {error}. Install its language server and toolchain, or configure its executable in Settings → Code navigation.", config.name, config.executable)))?;
        let mut stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let (sender, mut messages) = mpsc::unbounded_channel::<Value>();
        let inner = Arc::new(Inner {
            sender,
            pending: Mutex::new(HashMap::new()),
            child: AsyncMutex::new(child),
            sequence: AtomicU64::new(1),
            failed: AtomicBool::new(false),
            stderr: Mutex::new(String::new()),
            analysis: tokio::sync::watch::channel(AnalysisStatus::default()).0,
        });
        tokio::spawn(async move {
            while let Some(message) = messages.recv().await {
                let bytes = serde_json::to_vec(&message).unwrap();
                if stdin
                    .write_all(format!("Content-Length: {}\r\n\r\n", bytes.len()).as_bytes())
                    .await
                    .is_err()
                    || stdin.write_all(&bytes).await.is_err()
                    || stdin.flush().await.is_err()
                {
                    break;
                }
            }
        });
        let weak = Arc::downgrade(&inner);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut buffer = [0u8; 4096];
            while let Ok(count) = reader.read(&mut buffer).await {
                if count == 0 {
                    break;
                }
                let Some(inner) = weak.upgrade() else { break };
                let mut text = inner.stderr.lock();
                text.push_str(&String::from_utf8_lossy(&buffer[..count]));
                if text.len() > 8192 {
                    *text = text
                        .chars()
                        .rev()
                        .take(4096)
                        .collect::<String>()
                        .chars()
                        .rev()
                        .collect();
                }
            }
        });
        let weak = Arc::downgrade(&inner);
        let settings = config.settings.clone();
        let root_uri = uri(root)?;
        let workspace_uri = root_uri.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let failure = loop {
                let mut length = None;
                let mut header = String::new();
                let mut broken = false;
                let mut header_bytes = 0;
                loop {
                    header.clear();
                    match (&mut reader).take(8193).read_line(&mut header).await {
                        Ok(0) | Err(_) => {
                            broken = true;
                            break;
                        }
                        _ => {}
                    }
                    if header == "\r\n" || header == "\n" {
                        break;
                    }
                    header_bytes += header.len();
                    if header_bytes > 8192 {
                        broken = true;
                        break;
                    }
                    if let Some((name, value)) = header.split_once(':') {
                        if name.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse::<usize>().ok();
                        }
                    }
                }
                if broken {
                    break "Language server exited. Check its toolchain and project dependencies, then retry.";
                }
                let Some(length) = length.filter(|length| *length <= 64 * 1024 * 1024) else {
                    break "Invalid language-server message size";
                };
                let mut bytes = vec![0; length];
                if reader.read_exact(&mut bytes).await.is_err() {
                    break "Language server disconnected";
                }
                let Ok(message) = serde_json::from_slice::<Value>(&bytes) else {
                    break "Invalid language-server JSON";
                };
                let Some(inner) = weak.upgrade() else { return };
                if let Some(method) = message.get("method").and_then(Value::as_str) {
                    if let Some(id) = message.get("id") {
                        let params = &message["params"];
                        let result = match method {
                            "workspace/configuration" => Some(Value::Array(
                                params["items"]
                                    .as_array()
                                    .into_iter()
                                    .flatten()
                                    .map(|item| configuration(&settings, item["section"].as_str()))
                                    .collect(),
                            )),
                            "workspace/workspaceFolders" => {
                                Some(json!([{"uri":workspace_uri,"name":"Peer snapshot"}]))
                            }
                            "window/workDoneProgress/create"
                            | "client/registerCapability"
                            | "client/unregisterCapability"
                            | "window/showMessageRequest" => Some(Value::Null),
                            "workspace/applyEdit" => {
                                Some(json!({"applied":false,"failureReason":"Peer is read-only"}))
                            }
                            _ => None,
                        };
                        let reply = match result {
                            Some(result) => json!({"jsonrpc":"2.0", "id":id, "result":result}),
                            None => {
                                json!({"jsonrpc":"2.0", "id":id,"error":{"code":-32601,"message":"Method not supported"}})
                            }
                        };
                        let _ = inner.sender.send(reply);
                    } else if method == "experimental/serverStatus" {
                        if let Some(quiescent) = message["params"]["quiescent"].as_bool() {
                            inner.analysis.send_modify(|status| {
                                if status.quiescent != Some(quiescent) {
                                    status.quiescent = Some(quiescent);
                                    status.revision += 1;
                                }
                            });
                        }
                    }
                } else if let Some(id) = message["id"].as_u64() {
                    if let Some(sender) = inner.pending.lock().remove(&id) {
                        // Keep the protocol error code until the request decides
                        // whether a frozen-source navigation query can be retried.
                        let _ = sender.send(Ok(message));
                    }
                }
            };
            if let Some(inner) = weak.upgrade() {
                inner.failed.store(true, Ordering::SeqCst);
                inner.analysis.send_modify(|_| {});
                let _ = inner.child.lock().await.start_kill();
                let detail = inner.stderr.lock().clone();
                for (_, sender) in inner.pending.lock().drain() {
                    let _ = sender.send(Err(NavigationError::new(
                        "serverError",
                        format!("{failure}\n{detail}").trim(),
                    )));
                }
            }
        });
        let mut client = Self {
            inner,
            require_analysis_status: false,
            capabilities: Value::Null,
        };
        let result = client.request("initialize", json!({
            "processId":std::process::id(),"clientInfo":{"name":"Peer","version":env!("CARGO_PKG_VERSION")},
            "rootUri":root_uri,"workspaceFolders":[{"uri":root_uri,"name":"Peer snapshot"}],
            "initializationOptions":config.initialization_options,
            "capabilities":{"general":{"positionEncodings":["utf-16"]},
                "workspace":{"configuration":true,"workspaceFolders":true,"applyEdit":false},
                "window":{"workDoneProgress":true},
                "experimental":{"serverStatusNotification":true},
                "textDocument":{"definition":{"linkSupport":true},"references":{},"synchronization":{"didSave":false}}}
        }), Duration::from_secs(60)).await?;
        client.capabilities = result["capabilities"].clone();
        // rust-analyzer can answer with an empty result before its first status
        // notification. Detect the server, not a preset ID or executable path.
        client.require_analysis_status =
            result["serverInfo"]["name"].as_str() == Some("rust-analyzer");
        if client.capabilities["positionEncoding"]
            .as_str()
            .is_some_and(|encoding| encoding != "utf-16")
        {
            return Err(NavigationError::new(
                "unsupported",
                "Language server did not negotiate UTF-16 positions",
            ));
        }
        client.notify("initialized", json!({}))?;
        client.notify(
            "workspace/didChangeConfiguration",
            json!({"settings":config.settings}),
        )?;
        Ok(client)
    }
    pub fn notify(&self, method: &str, params: Value) -> Result<(), NavigationError> {
        self.inner
            .sender
            .send(json!({"jsonrpc":"2.0","method":method,"params":params}))
            .map_err(|_| NavigationError::new("serverError", "Language server disconnected"))
    }
    pub async fn request(&self, method: &str, params: Value, timeout: Duration) -> Reply {
        let navigation_request = matches!(
            method,
            "textDocument/definition" | "textDocument/references"
        );
        let mut message = json!({"jsonrpc":"2.0","method":method,"params":params});
        let mut analysis = navigation_request.then(|| self.inner.analysis.subscribe());
        tokio::time::timeout(timeout, async {
            loop {
                let revision = if let Some(analysis) = &mut analysis {
                    analysis
                        .wait_for(|status| {
                            self.inner.failed.load(Ordering::SeqCst)
                                || status.quiescent.unwrap_or(!self.require_analysis_status)
                        })
                        .await
                        .map_err(|_| {
                            NavigationError::new("serverError", "Language server disconnected")
                        })?
                        .revision
                } else {
                    0
                };
                if !self.alive() {
                    return Err(NavigationError::new(
                        "serverError",
                        "Language server exited; retry to restart it",
                    ));
                }
                let id = self.inner.sequence.fetch_add(1, Ordering::Relaxed);
                let (sender, receiver) = oneshot::channel();
                self.inner.pending.lock().insert(id, sender);
                let _pending = Pending {
                    inner: Arc::downgrade(&self.inner),
                    id,
                };
                message["id"] = json!(id);
                self.inner
                    .sender
                    .send(if navigation_request {
                        message.clone()
                    } else {
                        message.take()
                    })
                    .map_err(|_| {
                        NavigationError::new("serverError", "Language server disconnected")
                    })?;
                let mut response = receiver.await.map_err(|_| {
                    NavigationError::new("serverError", "Language server disconnected")
                })??;
                if let Some(error) = response.get("error") {
                    // Opening a document or background indexing can invalidate
                    // analysis even though Peer's snapshot source is unchanged.
                    // Retry only LSP ContentModified, within the original deadline.
                    if navigation_request && error["code"].as_i64() == Some(-32801) {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                    return Err(NavigationError::new(
                        "serverError",
                        error["message"].as_str().unwrap_or("Language-server error"),
                    ));
                }
                if navigation_request && self.inner.analysis.borrow().revision != revision {
                    // Indexing changed while this query was in flight. Even if
                    // the server is ready again, this response may be incomplete.
                    continue;
                }
                return Ok(response
                    .get_mut("result")
                    .map(Value::take)
                    .unwrap_or(Value::Null));
            }
        })
        .await
        .map_err(|_| {
            NavigationError::new(
                "timeout",
                "Language server timed out. Check project dependencies or retry after indexing.",
            )
        })?
    }
    pub fn alive(&self) -> bool {
        !self.inner.failed.load(Ordering::SeqCst)
            && self
                .inner
                .child
                .try_lock()
                .map_or(true, |mut child| child.try_wait().ok().flatten().is_none())
    }
    pub async fn shutdown(&self) {
        let _ = self
            .request("shutdown", Value::Null, Duration::from_secs(1))
            .await;
        let _ = self.notify("exit", Value::Null);
        let mut child = self.inner.child.lock().await;
        let _ = child.start_kill();
        // Windows cannot remove the workspace while it is the server's current
        // directory. Keep ownership and wait for exit before releasing it.
        let _ = child.wait().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, LanguageServer, String) {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("call.ts");
        std::fs::write(&path, "hang();\nconst value = 1;\nvalue;\n").unwrap();
        let mut server = crate::navigation::default_servers().remove(1);
        server.executable = "node".into();
        server.args = vec![Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/support/fake-lsp.mjs")
            .to_str()
            .unwrap()
            .into()];
        let uri = uri(&path).unwrap();
        (root, server, uri)
    }

    #[tokio::test]
    async fn navigation_waits_for_initial_analysis_status() {
        let (root, mut server, uri) = fixture();
        server
            .env
            .insert("PEER_FAKE_ANALYSIS".into(), "startup".into());
        let client = Client::start(&server, root.path()).await.unwrap();
        let query = client.request(
            "textDocument/definition",
            json!({"textDocument":{"uri":uri},"position":{"line":2,"character":1}}),
            Duration::from_secs(2),
        );
        tokio::pin!(query);
        // The barrier replies after any prematurely issued query. No sleep or
        // timing threshold is needed to expose an empty result during startup.
        tokio::select! {
            biased;
            result = &mut query => panic!("Query finished before analysis was ready: {result:?}"),
            result = client.request("fixture/barrier", Value::Null, Duration::from_secs(2)) => {
                result.unwrap();
            }
        }
        client.notify("fixture/analysisReady", Value::Null).unwrap();
        let result = query.await.unwrap();
        assert_eq!(result[0]["range"]["start"]["line"], 1);
        client.shutdown().await;
    }

    #[tokio::test]
    async fn navigation_reissues_results_invalidated_by_analysis_transitions() {
        let (root, mut server, uri) = fixture();
        server
            .env
            .insert("PEER_FAKE_ANALYSIS".into(), "inflight".into());
        let client = Client::start(&server, root.path()).await.unwrap();
        for (method, expected_line) in [
            ("textDocument/definition", 1),
            ("textDocument/references", 2),
        ] {
            let result = client
                .request(
                    method,
                    json!({"textDocument":{"uri":uri},"position":{"line":2,"character":1}}),
                    Duration::from_secs(2),
                )
                .await
                .unwrap();
            assert_eq!(
                result[0]["range"]["start"]["line"], expected_line,
                "{method}"
            );
        }
        // A ready server's genuinely empty response must not enter a retry loop.
        let empty = client
            .request(
                "textDocument/definition",
                json!({"textDocument":{"uri":uri},"position":{"line":1,"character":12}}),
                Duration::from_secs(2),
            )
            .await
            .unwrap();
        assert_eq!(empty, json!([]));
        client.shutdown().await;
    }

    #[tokio::test]
    async fn cancelling_an_analysis_wait_does_not_poison_later_navigation() {
        let (root, mut server, uri) = fixture();
        server
            .env
            .insert("PEER_FAKE_ANALYSIS".into(), "busy".into());
        let client = Client::start(&server, root.path()).await.unwrap();
        let params = json!({"textDocument":{"uri":uri},"position":{"line":2,"character":1}});
        let task_client = client.clone();
        let task_params = params.clone();
        let mut query = tokio::spawn(async move {
            task_client
                .request(
                    "textDocument/definition",
                    task_params,
                    Duration::from_secs(5),
                )
                .await
        });
        tokio::select! {
            biased;
            result = &mut query => panic!("Query finished while analysis was busy: {result:?}"),
            result = client.request("fixture/barrier", Value::Null, Duration::from_secs(2)) => {
                result.unwrap();
            }
        }
        query.abort();
        assert!(query.await.unwrap_err().is_cancelled());
        client.notify("fixture/analysisReady", Value::Null).unwrap();
        let result = client
            .request("textDocument/definition", params, Duration::from_secs(2))
            .await
            .unwrap();
        assert_eq!(result[0]["range"]["start"]["line"], 1);
        client.shutdown().await;
    }

    #[tokio::test]
    async fn analysis_waits_respect_deadlines_and_server_exit() {
        let (root, mut server, uri) = fixture();
        server
            .env
            .insert("PEER_FAKE_ANALYSIS".into(), "busy".into());
        let client = Client::start(&server, root.path()).await.unwrap();
        let params = json!({"textDocument":{"uri":uri},"position":{"line":2,"character":1}});
        let error = tokio::time::timeout(
            Duration::from_secs(2),
            client.request(
                "textDocument/definition",
                params.clone(),
                Duration::from_millis(50),
            ),
        )
        .await
        .expect("Waiting for analysis exceeded the request deadline")
        .unwrap_err();
        assert_eq!(error.code, "timeout");
        let query = client.request("textDocument/definition", params, Duration::from_secs(5));
        tokio::pin!(query);
        tokio::select! {
            biased;
            result = &mut query => panic!("Query finished while analysis was busy: {result:?}"),
            result = client.request("fixture/barrier", Value::Null, Duration::from_secs(2)) => {
                result.unwrap();
            }
        }
        client.notify("fixture/crash", Value::Null).unwrap();
        let error = tokio::time::timeout(Duration::from_secs(2), query)
            .await
            .expect("Server exit did not wake the analysis wait")
            .unwrap_err();
        assert_eq!(error.code, "serverError");
        client.shutdown().await;
    }

    #[tokio::test]
    async fn other_server_errors_are_not_retried() {
        for code in [-32603, -32800, -32802] {
            let (root, mut server, uri) = fixture();
            server.env.insert(
                "PEER_FAKE_ERRORS".into(),
                json!({"code": code, "count": 1}).to_string(),
            );
            let client = Client::start(&server, root.path()).await.unwrap();
            for method in ["textDocument/definition", "textDocument/references"] {
                let error = client
                    .request(
                        method,
                        json!({"textDocument":{"uri":uri},"position":{"line":2,"character":1}}),
                        Duration::from_secs(2),
                    )
                    .await
                    .unwrap_err();
                assert_eq!(error.code, "serverError", "{method}: {code}");
                assert_eq!(error.message, "content modified");
            }
            client.shutdown().await;
        }
    }

    #[tokio::test]
    async fn content_modified_retries_share_the_original_deadline() {
        let (root, mut server, uri) = fixture();
        server.env.insert(
            "PEER_FAKE_ERRORS".into(),
            json!({"code": -32801, "count": 1000}).to_string(),
        );
        let client = Client::start(&server, root.path()).await.unwrap();
        let error = tokio::time::timeout(
            Duration::from_secs(2),
            client.request(
                "textDocument/definition",
                json!({"textDocument":{"uri":uri},"position":{"line":2,"character":1}}),
                Duration::from_millis(250),
            ),
        )
        .await
        .expect("ContentModified retries extended the request deadline")
        .unwrap_err();
        assert_eq!(error.code, "timeout");
        client.shutdown().await;
    }

    #[tokio::test]
    async fn a_timed_out_request_does_not_poison_the_connection() {
        let (root, mut server, uri) = fixture();
        server.settings = json!({"fixture":{"enabled":true,"nested":{"value":42}}});
        server.env.insert(
            "PEER_FAKE_EXPECT_CONFIG".into(),
            json!([server.settings["fixture"]]).to_string(),
        );
        let client = Client::start(&server, root.path()).await.unwrap();
        let error = client
            .request(
                "textDocument/definition",
                json!({"textDocument":{"uri":uri},"position":{"line":0,"character":1}}),
                Duration::from_millis(50),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "timeout");
        let result = client
            .request(
                "textDocument/definition",
                json!({"textDocument":{"uri":uri},"position":{"line":2,"character":1}}),
                Duration::from_secs(2),
            )
            .await
            .unwrap();
        assert_eq!(result[0]["range"]["start"]["line"], 1);
        client.shutdown().await;
        assert!(
            client
                .inner
                .child
                .lock()
                .await
                .try_wait()
                .unwrap()
                .is_some(),
            "shutdown returned before the language-server process exited"
        );
        assert!(!client.alive());
        root.close().unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn parse_shell_env_reads_path_and_go_vars_and_stops_at_end_marker() {
        let stream = concat!(
            "login banner\ninteractive banner\0",
            "PEER_ENV\0",
            "PATH\0/home/me/.gvm/bin:/usr/bin\0",
            "GOPATH\0/home/me/.gvm/pkgsets/go1.24/global\0",
            "GOMODCACHE\0/home/me/go cache/mod\0",
            "PEER_END\0",
            "trailing background job output without nul",
        );
        let mut reader = BufReader::new(stream.as_bytes());
        let env = parse_shell_env(&mut reader, 64 * 1024).await.unwrap();
        assert_eq!(env.path, "/home/me/.gvm/bin:/usr/bin");
        assert_eq!(
            env.gopath.as_deref(),
            Some(std::ffi::OsStr::new("/home/me/.gvm/pkgsets/go1.24/global"))
        );
        assert_eq!(
            env.gomodcache.as_deref(),
            Some(std::ffi::OsStr::new("/home/me/go cache/mod"))
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn parse_shell_env_omits_empty_go_vars_and_rejects_malformed_frames() {
        let minimal = b"\0PEER_ENV\0PATH\0/usr/bin\0GOPATH\0\0GOMODCACHE\0\0PEER_END\0";
        let env = parse_shell_env(&mut BufReader::new(&minimal[..]), 64 * 1024)
            .await
            .unwrap();
        assert_eq!(env.path, "/usr/bin");
        assert_eq!(env.gopath, None);
        assert_eq!(env.gomodcache, None);

        for invalid in [
            b"\0PEER_ENV\0PATH\0\0PEER_END\0".as_slice(),
            b"\0PEER_ENV\0GOPATH\0/tmp/gp\0PEER_END\0".as_slice(),
            b"\0PEER_ENV\0PATH\0/usr/bin\0UNKNOWN\0x\0PEER_END\0".as_slice(),
            b"\0PEER_ENV\0PATH\0/usr/bin\0".as_slice(),
        ] {
            assert!(
                parse_shell_env(&mut BufReader::new(invalid), 64 * 1024)
                    .await
                    .is_err(),
                "expected malformed shell env frame to fail: {:?}",
                String::from_utf8_lossy(invalid)
            );
        }

        assert!(parse_shell_env(&mut BufReader::new(&minimal[..]), 16)
            .await
            .is_err());
    }

    #[cfg(unix)]
    #[test]
    fn merge_paths_preserves_session_overrides_while_preferring_shell_over_system_dirs() {
        use std::ffi::OsStr;

        // macOS Finder-style minimal PATH
        assert_eq!(
            merge_paths(
                Some(OsStr::new("/usr/bin:/bin:/usr/sbin:/sbin")),
                OsStr::new("/Users/me/.gvm/bin:/opt/homebrew/bin:/usr/bin:/bin"),
            ),
            "/Users/me/.gvm/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        );

        // Linux desktop-style minimal PATH
        assert_eq!(
            merge_paths(
                Some(OsStr::new(
                    "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/snap/bin"
                )),
                OsStr::new("/home/me/.gvm/bin:/home/me/.cargo/bin:/usr/local/bin:/usr/bin:/bin"),
            ),
            "/home/me/.gvm/bin:/home/me/.cargo/bin:/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin:/usr/games:/snap/bin"
        );

        // Terminal/CI inherited PATH keeps active toolchains ahead of login-shell defaults
        assert_eq!(
            merge_paths(
                Some(OsStr::new(
                    "/opt/hostedtoolcache/go/1.26.8/x64/bin::/home/runner/go/bin:/usr/local/bin:/usr/bin:/bin"
                )),
                OsStr::new("/home/runner/.gvm/bin:/usr/local/bin:/usr/bin:/bin"),
            ),
            "/opt/hostedtoolcache/go/1.26.8/x64/bin:/home/runner/go/bin:/home/runner/.gvm/bin:/usr/local/bin:/usr/bin:/bin"
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolved_shell_overrides_scopes_go_vars_and_respects_precedence() {
        use std::ffi::OsStr;

        let servers = crate::navigation::default_servers();
        let mut go = servers.iter().find(|s| s.id == "go").unwrap().clone();
        let mut ts = servers
            .iter()
            .find(|s| s.id == "typescript")
            .unwrap()
            .clone();
        let mut custom_go = ts.clone();
        custom_go.id = "custom-go".into();
        custom_go.languages = [("go".into(), "go".into())].into();

        let shell = ShellEnv {
            path: "/home/me/.gvm/bin:/usr/bin".into(),
            gopath: Some("/home/me/.gvm/pkgsets/go1.24/global".into()),
            gomodcache: Some("/home/me/.gvm/modcache".into()),
        };

        // GUI launch (no inherited GOPATH/GOMODCACHE): Go servers receive all three.
        for server in [&go, &custom_go] {
            let resolved = resolved_shell_overrides(
                server,
                &shell,
                Some(OsStr::new("/usr/bin:/bin")),
                None,
                None,
            );
            assert_eq!(
                resolved,
                vec![
                    ("PATH", "/home/me/.gvm/bin:/usr/bin:/bin".into()),
                    ("GOPATH", "/home/me/.gvm/pkgsets/go1.24/global".into()),
                    ("GOMODCACHE", "/home/me/.gvm/modcache".into()),
                ]
            );
        }

        // Non-Go server receives PATH only, never GOPATH/GOMODCACHE.
        let resolved_ts =
            resolved_shell_overrides(&ts, &shell, Some(OsStr::new("/usr/bin:/bin")), None, None);
        assert_eq!(
            resolved_ts,
            vec![("PATH", "/home/me/.gvm/bin:/usr/bin:/bin".into())]
        );

        // Inherited GOPATH / GOMODCACHE (e.g. active terminal `gvm use` or explicit empty) wins.
        let resolved_inherited = resolved_shell_overrides(
            &go,
            &shell,
            Some(OsStr::new("/home/me/.gvm/go1.22/bin:/usr/bin")),
            Some(OsStr::new("/home/me/.gvm/pkgsets/go1.22/global")),
            Some(OsStr::new("")),
        );
        assert_eq!(
            resolved_inherited,
            vec![(
                "PATH",
                "/home/me/.gvm/go1.22/bin:/home/me/.gvm/bin:/usr/bin".into()
            )]
        );

        // Explicit server config env always wins, including empty overrides.
        go.env.insert("PATH".into(), "/custom/bin".into());
        go.env.insert("GOPATH".into(), "".into());
        go.env.insert("GOMODCACHE".into(), "/custom/mod".into());
        assert!(resolved_shell_overrides(&go, &shell, None, None, None).is_empty());
        assert!(!needs_login_shell_env(&go));

        ts.env.insert("PATH".into(), "/custom/bin".into());
        assert!(!needs_login_shell_env(&ts));
    }
}
