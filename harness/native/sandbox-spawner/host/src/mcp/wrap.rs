//! 組合模式的 stdio server 怎麼起：宿主照 `servers` 表的 `wrap` 把範本的 `command`／`args` 換成 spawner 的 `--guard` 或 `--exec`，
//! 語意照 `harness/apps/harness/src/mcp-sandbox.ts` 的兩個包裝（那一份仍給 `single` 與 CLI 用）。
//!
//! - 沙箱（`--exec`）：讀根是系統執行期的目錄與檔、`command`、`cwd` 與宣告的 `readable`，寫根是宣告的 `writable`。
//!   宣告的路徑、`command`、`cwd` 都不能包住使用者 home 或 serve 的 home，也不能落在 serve 的 home 底下；判斷前先 realpath，違反就不連線。
//!   系統那幾項若包住這兩個 home，那一項不給，不算拒絕。不是 Linux 或沒有 spawner 就拒絕連線，不退回直接起。
//! - 守衛（`--guard`）：不上沙箱。不是 Linux、沒有 spawner、`command` 不能執行、檔頭不是 `#!`／ELF 時不包、直接起。
//!
//! 主機事實（[`HostFacts`]）由啟動器寫進 `mcp` 那一列的 `stdioHost`，宿主不自己找 spawner、不自己猜 home；
//! 沒有那一格時沙箱列拒絕、守衛列直接起、不疊父環境。`parentEnv`（啟動器清過的父環境）疊在範本的 `env` 底下，同 `hostStdioConnection`。
//!
//! 包在 [`super::config::Server::parse`] 之前做：池的鍵含包過的 `command`／`args`。

use std::collections::BTreeSet;
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};

use crate::json::{Map, Value};

/// 一列要怎麼包。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Wrap {
    Guard,
    Sandbox {
        readable: Vec<String>,
        writable: Vec<String>,
    },
}

/// 啟動器看到的主機事實。
#[derive(Debug, Clone)]
pub struct HostFacts {
    /// 沙箱與守衛只在 Linux 上有；產品是 `cfg!(target_os = "linux")`，測試換掉。
    pub linux: bool,
    /// spawner 執行檔；啟動器找不到就沒有。
    pub spawner: Option<String>,
    pub system_readable: Vec<String>,
    pub serve_home: String,
    pub user_homes: Vec<String>,
    pub parent_env: Map<String, Value>,
}

fn strings(value: Option<&Value>, what: &str) -> Result<Vec<String>, String> {
    let wrong = || format!("{what} 要是非空字串的陣列");
    match value {
        None => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item.as_str() {
                Some(text) if !text.is_empty() && !text.contains('\0') => Ok(text.to_string()),
                _ => Err(wrong()),
            })
            .collect(),
        Some(_) => Err(wrong()),
    }
}

/// 解 `stdioHost`。整份形狀不對就拒絕（啟動器寫的，壞了是程式錯）。
pub fn parse_facts(value: &Value) -> Result<HostFacts, String> {
    let Value::Object(fields) = value else {
        return Err("stdioHost 要是物件".into());
    };
    for key in fields.keys() {
        if ![
            "spawner",
            "systemReadable",
            "serveHome",
            "userHomes",
            "parentEnv",
        ]
        .contains(&key.as_str())
        {
            return Err(format!("stdioHost 不認得的欄位 {key}"));
        }
    }
    let spawner = match fields.get("spawner") {
        None => None,
        Some(Value::String(path)) if path.starts_with('/') => Some(path.clone()),
        Some(_) => return Err("stdioHost.spawner 要是絕對路徑".into()),
    };
    let Some(Value::String(serve_home)) = fields.get("serveHome") else {
        return Err("stdioHost.serveHome 要是字串".into());
    };
    let Some(Value::Object(parent_env)) = fields.get("parentEnv") else {
        return Err("stdioHost.parentEnv 要是物件".into());
    };
    Ok(HostFacts {
        linux: cfg!(target_os = "linux"),
        spawner,
        system_readable: strings(fields.get("systemReadable"), "stdioHost.systemReadable")?,
        serve_home: serve_home.clone(),
        user_homes: strings(fields.get("userHomes"), "stdioHost.userHomes")?,
        parent_env: parent_env.clone(),
    })
}

/// 解一列的 `wrap` 與 `sandbox`。
pub fn parse_wrap(wrap: Option<&Value>, sandbox: Option<&Value>) -> Result<Option<Wrap>, String> {
    let kind = match wrap {
        None | Some(Value::Null) => None,
        Some(Value::String(kind)) => Some(kind.as_str()),
        Some(_) => return Err("wrap 要是 sandbox 或 guard".into()),
    };
    if kind != Some("sandbox") && sandbox.is_some() {
        return Err("sandbox 只能跟 wrap: sandbox 一起".into());
    }
    match kind {
        None => Ok(None),
        Some("guard") => Ok(Some(Wrap::Guard)),
        Some("sandbox") => {
            let empty = Map::new();
            let fields = match sandbox {
                None => &empty,
                Some(Value::Object(fields)) => fields,
                Some(_) => return Err("sandbox 要是物件".into()),
            };
            for key in fields.keys() {
                if !["readable", "writable"].contains(&key.as_str()) {
                    return Err(format!("sandbox 不認得的欄位 {key}"));
                }
            }
            Ok(Some(Wrap::Sandbox {
                readable: strings(fields.get("readable"), "sandbox.readable")?,
                writable: strings(fields.get("writable"), "sandbox.writable")?,
            }))
        }
        Some(_) => Err("wrap 要是 sandbox 或 guard".into()),
    }
}

/// `access(2)` 的 `X_OK`。
fn executable(path: &Path) -> bool {
    let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY：`path` 是 NUL 結尾的 C 字串，`access` 只讀它。
    unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 }
}

/// 開頭是 `#!` 或 ELF magic，`execvp` 不用靠 shell 退回就起得來。讀不到檔頭算不是。
fn execs_directly(path: &Path) -> bool {
    let mut head = Vec::with_capacity(4);
    let read = std::fs::File::open(path).and_then(|file| file.take(4).read_to_end(&mut head));
    read.is_ok() && (head.starts_with(b"#!") || head == b"\x7fELF")
}

/// 字面解掉 `.` 與 `..`（同 Node 的 `path.resolve`），之後才 realpath。
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

fn real(path: &str) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path))
}

fn text(path: PathBuf) -> Result<String, String> {
    path.into_os_string()
        .into_string()
        .map_err(|path| format!("路徑不是 UTF-8：{}", path.to_string_lossy()))
}

/// `--exec` 的參數。
fn sandbox_args(
    facts: &HostFacts,
    command: &str,
    cwd: Option<&str>,
    readable: &[String],
    writable: &[String],
) -> Result<Vec<String>, String> {
    let homes: Vec<PathBuf> = facts.user_homes.iter().map(|home| real(home)).collect();
    let serve = real(&facts.serve_home);
    // `Path::starts_with` 逐個元件比，同 TS 的 `within`。
    let forbidden = |path: &Path| {
        homes.iter().any(|home| home.starts_with(path))
            || serve.starts_with(path)
            || path.starts_with(&serve)
    };
    let base = match cwd {
        Some(cwd) => PathBuf::from(cwd),
        None => std::env::current_dir().map_err(|why| format!("讀不到工作目錄：{why}"))?,
    };
    let declared = |path: &str| -> Result<String, String> {
        let found = std::fs::canonicalize(normalize(&base.join(path)))
            .map_err(|_| format!("sandbox 的路徑不存在：{path}"))?;
        if forbidden(&found) {
            return Err(format!("sandbox 不能開這個路徑：{path}"));
        }
        text(found)
    };
    if !executable(Path::new(command)) {
        return Err(format!("找不到可執行的 {command}"));
    }
    let mut given = vec![declared(command)?];
    if let Some(cwd) = cwd {
        given.push(declared(cwd)?);
    }
    for path in readable {
        given.push(declared(path)?);
    }
    let writable = writable
        .iter()
        .map(|path| declared(path))
        .collect::<Result<Vec<_>, _>>()?;
    let mut roots = Vec::new();
    for path in &facts.system_readable {
        if std::fs::metadata(path).is_ok() {
            let found = real(path);
            if !forbidden(&found) {
                roots.push(text(found)?);
            }
        }
    }
    roots.extend(given);
    let mut seen = BTreeSet::new();
    roots.retain(|path| seen.insert(path.clone()));
    let mut args = vec!["--exec".to_string()];
    for (flag, paths) in [("--read", roots), ("--write", writable)] {
        for path in paths {
            args.push(flag.to_string());
            args.push(path);
        }
    }
    args.push("--".to_string());
    Ok(args)
}

/// 把範本換成包過的。範本已經照 [`super::named`] 驗過形狀；不是 stdio 的原樣回。
pub fn apply(
    template: &Value,
    wrap: Option<&Wrap>,
    facts: Option<&HostFacts>,
) -> Result<Value, String> {
    let mut out = template.clone();
    let Some(connection) = out.get_mut("connection").and_then(Value::as_object_mut) else {
        return Ok(out);
    };
    if connection.get("transport").and_then(Value::as_str) != Some("stdio") {
        return Ok(out);
    }
    if let Some(facts) = facts {
        let mut env = facts.parent_env.clone();
        if let Some(Value::Object(declared)) = connection.get("env") {
            for (name, value) in declared {
                env.insert(name.clone(), value.clone());
            }
        }
        connection.insert("env".into(), Value::Object(env));
    }
    let Some(wrap) = wrap else {
        return Ok(out);
    };
    let host = facts
        .filter(|facts| facts.linux)
        .and_then(|facts| facts.spawner.as_ref().map(|spawner| (facts, spawner)));
    let command = connection
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let mut args = match wrap {
        Wrap::Guard => {
            let path = Path::new(&command);
            if host.is_none() || !executable(path) || !execs_directly(path) {
                return Ok(out);
            }
            vec!["--guard".to_string(), "--".to_string()]
        }
        Wrap::Sandbox { readable, writable } => {
            let Some((facts, _)) = host else {
                return Err("這台主機沒有沙箱，宣告了 sandbox 的 server 不連線".into());
            };
            let cwd = connection.get("cwd").and_then(Value::as_str);
            sandbox_args(facts, &command, cwd, readable, writable)?
        }
    };
    let Some((_, spawner)) = host else {
        return Ok(out);
    };
    args.push(command);
    if let Some(Value::Array(given)) = connection.get("args") {
        args.extend(given.iter().filter_map(Value::as_str).map(str::to_string));
    }
    connection.insert("command".into(), spawner.clone().into());
    connection.insert(
        "args".into(),
        Value::Array(args.into_iter().map(Value::from).collect()),
    );
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// 每支測試自己的目錄，結束時收掉；路徑先 canonicalize（macOS 的暫存目錄是連結）。
    struct Dir(PathBuf);

    impl Dir {
        fn new(label: &str) -> Dir {
            let path =
                std::env::temp_dir().join(format!("nexus-wrap-{}-{label}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("建得起來");
            Dir(std::fs::canonicalize(path).expect("realpath"))
        }

        fn dir(&self, name: &str) -> String {
            let path = self.0.join(name);
            std::fs::create_dir_all(&path).expect("目錄");
            path.to_str().expect("UTF-8").to_string()
        }

        fn file(&self, name: &str, content: &[u8], mode: u32) -> String {
            let path = self.0.join(name);
            std::fs::write(&path, content).expect("寫檔");
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).expect("權限");
            path.to_str().expect("UTF-8").to_string()
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn facts(dir: &Dir) -> HostFacts {
        HostFacts {
            linux: true,
            spawner: Some("/opt/spawner".into()),
            system_readable: vec![dir.dir("system"), dir.0.join("缺席").display().to_string()],
            serve_home: dir.dir("home/serve"),
            user_homes: vec![dir.dir("home")],
            parent_env: Map::new(),
        }
    }

    fn template(command: &str, extra: &str) -> Value {
        serde_json::from_str(&format!(
            r#"{{"serverName":"s","connection":{{"transport":"stdio","command":"{command}","args":["a","b"],"env":{{"MODE":"x"}}{extra}}}}}"#
        ))
        .expect("JSON")
    }

    fn started(value: &Value) -> (String, Vec<String>) {
        let connection = &value["connection"];
        let args = connection["args"].as_array().expect("args");
        (
            connection["command"].as_str().expect("command").to_string(),
            args.iter()
                .map(|a| a.as_str().expect("字串").to_string())
                .collect(),
        )
    }

    fn sandbox(readable: &[&str], writable: &[&str]) -> Wrap {
        let owned = |paths: &[&str]| paths.iter().map(|p| p.to_string()).collect();
        Wrap::Sandbox {
            readable: owned(readable),
            writable: owned(writable),
        }
    }

    #[test]
    fn 沙箱把讀根寫根換成_exec_的參數() {
        let dir = Dir::new("exec");
        let command = dir.file("server", b"#!/bin/sh\n", 0o755);
        let (data, out, cwd) = (dir.dir("data"), dir.dir("out"), dir.dir("cwd"));
        std::os::unix::fs::symlink(&data, dir.0.join("cwd/link")).expect("連結");
        let wrapped = apply(
            &template(&command, &format!(r#","cwd":"{cwd}""#)),
            // 相對路徑照 cwd 解，連結先解掉；重複的讀根只留一次。
            Some(&sandbox(&["link", "../data"], &["../out"])),
            Some(&facts(&dir)),
        )
        .expect("包得了");
        let system = dir.dir("system");
        let expected = [
            "--exec", "--read", &system, "--read", &command, "--read", &cwd, "--read", &data,
            "--write", &out, "--", &command, "a", "b",
        ];
        let (program, args) = started(&wrapped);
        assert_eq!(program, "/opt/spawner");
        assert_eq!(args, expected);
    }

    #[test]
    fn 沙箱不開包住_home_或落在_serve_home_底下的路徑() {
        let dir = Dir::new("forbidden");
        let command = dir.file("server", b"#!/bin/sh\n", 0o755);
        let mut facts = facts(&dir);
        // 第二個 home 底下沒有 serve home：只有「包住使用者 home」這一條擋得到它。
        let other = dir.dir("other/home");
        facts.user_homes.push(other.clone());
        let (home, inside) = (dir.dir("home"), dir.dir("home/serve/threads"));
        let (above, over) = (dir.0.display().to_string(), dir.dir("other"));
        for path in [&home, &above, &inside, &other, &over].map(String::as_str) {
            for wrap in [sandbox(&[path], &[]), sandbox(&[], &[path])] {
                let why =
                    apply(&template(&command, ""), Some(&wrap), Some(&facts)).expect_err("要拒絕");
                assert!(why.contains("sandbox 不能開這個路徑"), "{path}: {why}");
            }
        }
        // 使用者 home 底下、不是 serve home 的放行。
        let project = dir.dir("home/project");
        apply(
            &template(&command, ""),
            Some(&sandbox(&[&project], &[])),
            Some(&facts),
        )
        .expect("home 底下可以開");
    }

    #[test]
    fn 沙箱的_command_與_cwd_也照同一條規則() {
        let dir = Dir::new("command-cwd");
        let hidden = dir.dir("home/serve");
        let command = dir.file("home/serve/server", b"#!/bin/sh\n", 0o755);
        let facts = facts(&dir);
        let why = apply(
            &template(&command, ""),
            Some(&sandbox(&[], &[])),
            Some(&facts),
        )
        .expect_err("command 在 serve home 裡");
        assert!(why.contains("sandbox 不能開這個路徑"), "{why}");
        let command = dir.file("server", b"#!/bin/sh\n", 0o755);
        let why = apply(
            &template(&command, &format!(r#","cwd":"{hidden}""#)),
            Some(&sandbox(&[], &[])),
            Some(&facts),
        )
        .expect_err("cwd 是 serve home");
        assert!(why.contains("sandbox 不能開這個路徑"), "{why}");
    }

    #[test]
    fn 包住_home_的系統路徑只是不給() {
        let dir = Dir::new("system-home");
        let command = dir.file("server", b"#!/bin/sh\n", 0o755);
        let mut facts = facts(&dir);
        let above = dir.0.display().to_string();
        facts.system_readable.push(above.clone());
        let wrapped = apply(
            &template(&command, ""),
            Some(&sandbox(&[], &[])),
            Some(&facts),
        )
        .expect("不算拒絕");
        assert!(!started(&wrapped).1.contains(&above));
    }

    #[test]
    fn 沙箱要的東西不在就拒絕() {
        let dir = Dir::new("refuse");
        let command = dir.file("server", b"#!/bin/sh\n", 0o755);
        let plain = dir.file("plain", b"#!/bin/sh\n", 0o644);
        let ok = facts(&dir);
        let why = |facts: Option<&HostFacts>, command: &str, wrap: &Wrap| {
            apply(&template(command, ""), Some(wrap), facts).expect_err("要拒絕")
        };
        let empty = sandbox(&[], &[]);
        let darwin = HostFacts {
            linux: false,
            ..ok.clone()
        };
        let no_spawner = HostFacts {
            spawner: None,
            ..ok.clone()
        };
        for facts in [None, Some(&darwin), Some(&no_spawner)] {
            assert!(why(facts, &command, &empty).contains("沒有沙箱"));
        }
        assert!(why(Some(&ok), &plain, &empty).contains("找不到可執行的"));
        let missing = why(Some(&ok), &command, &sandbox(&["/nexus-沒有這個"], &[]));
        assert!(missing.contains("sandbox 的路徑不存在"), "{missing}");
    }

    #[test]
    fn 守衛只包_shebang_與_elf() {
        let dir = Dir::new("guard");
        let facts = facts(&dir);
        for (name, head) in [("script", &b"#!/bin/sh\n"[..]), ("elf", b"\x7fELF\x02")] {
            let command = dir.file(name, head, 0o755);
            let wrapped = apply(&template(&command, ""), Some(&Wrap::Guard), Some(&facts))
                .expect("守衛不拒絕");
            let (program, args) = started(&wrapped);
            assert_eq!(program, "/opt/spawner", "{name}");
            assert_eq!(args, ["--guard", "--", &command, "a", "b"], "{name}");
        }
    }

    #[test]
    fn 守衛包不了就直接起() {
        let dir = Dir::new("guard-direct");
        let ok = facts(&dir);
        let script = dir.file("script", b"#!/bin/sh\n", 0o755);
        let other = dir.file("other", b"MZ", 0o755);
        let plain = dir.file("plain", b"#!/bin/sh\n", 0o644);
        let darwin = HostFacts {
            linux: false,
            ..ok.clone()
        };
        let no_spawner = HostFacts {
            spawner: None,
            ..ok.clone()
        };
        let cases = [
            (&darwin, script.as_str()),
            (&no_spawner, script.as_str()),
            (&ok, other.as_str()),
            (&ok, plain.as_str()),
            (&ok, "/nexus-沒有這個"),
        ];
        for (facts, command) in cases {
            let wrapped =
                apply(&template(command, ""), Some(&Wrap::Guard), Some(facts)).expect("守衛不拒絕");
            assert_eq!(started(&wrapped).0, command);
        }
    }

    #[test]
    fn 父環境在前_宣告的在後() {
        let dir = Dir::new("env");
        let mut facts = facts(&dir);
        facts.parent_env = serde_json::from_str(r#"{"MODE":"parent","LANG":"C"}"#).expect("JSON");
        let wrapped = apply(&template("/x", ""), None, Some(&facts)).expect("不包");
        assert_eq!(
            wrapped["connection"]["env"],
            serde_json::json!({"MODE":"x","LANG":"C"})
        );
        let untouched = apply(&template("/x", ""), None, None).expect("不包");
        assert_eq!(untouched, template("/x", ""));
    }

    #[test]
    fn http_的範本原樣回() {
        let value: Value = serde_json::from_str(
            r#"{"serverName":"w","connection":{"transport":"http","url":"https://x.test/mcp"}}"#,
        )
        .expect("JSON");
        let dir = Dir::new("http");
        let out = apply(&value, Some(&Wrap::Guard), Some(&facts(&dir))).expect("原樣");
        assert_eq!(out, value);
    }

    #[test]
    fn wrap_與_sandbox_的形狀() {
        let value = |text: &str| serde_json::from_str::<Value>(text).expect("JSON");
        let guard = value(r#""guard""#);
        let kind = value(r#""sandbox""#);
        let roots = value(r#"{"readable":["/a"]}"#);
        assert_eq!(parse_wrap(None, None), Ok(None));
        assert_eq!(parse_wrap(Some(&Value::Null), None), Ok(None));
        assert_eq!(parse_wrap(Some(&guard), None), Ok(Some(Wrap::Guard)));
        assert_eq!(
            parse_wrap(Some(&kind), Some(&roots)),
            Ok(Some(sandbox(&["/a"], &[])))
        );
        assert_eq!(parse_wrap(Some(&kind), None), Ok(Some(sandbox(&[], &[]))));
        for (wrap, roots) in [
            (None, Some(&roots)),
            (Some(&guard), Some(&roots)),
            (Some(&value(r#""jail""#)), None),
            (Some(&value("1")), None),
            (Some(&kind), Some(&value("true"))),
            (Some(&kind), Some(&value(r#"{"network":true}"#))),
            (Some(&kind), Some(&value(r#"{"readable":"/a"}"#))),
            (Some(&kind), Some(&value(r#"{"writable":[""]}"#))),
        ] {
            assert!(parse_wrap(wrap, roots).is_err(), "{wrap:?} {roots:?}");
        }
    }

    #[test]
    fn stdio_host_的形狀() {
        let value = |text: &str| serde_json::from_str::<Value>(text).expect("JSON");
        let facts = parse_facts(&value(
            r#"{"spawner":"/s","systemReadable":["/usr"],"serveHome":"/h/.n","userHomes":["/h"],"parentEnv":{"LANG":"C"}}"#,
        ))
        .expect("解得開");
        assert_eq!(facts.spawner.as_deref(), Some("/s"));
        assert_eq!(facts.linux, cfg!(target_os = "linux"));
        for bad in [
            "1",
            r#"{"parentEnv":{}}"#,
            r#"{"serveHome":"/h"}"#,
            r#"{"serveHome":"/h","parentEnv":{},"spawner":"s"}"#,
            r#"{"serveHome":"/h","parentEnv":{},"userHomes":[1]}"#,
            r#"{"serveHome":"/h","parentEnv":{},"x":1}"#,
        ] {
            assert!(parse_facts(&value(bad)).is_err(), "{bad}");
        }
    }
}
