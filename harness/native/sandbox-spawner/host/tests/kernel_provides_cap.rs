//! 服務名上限是整個行程共用的狀態，所以這一支自己一個測試執行檔。

use nexus_host::json;
use nexus_host::kernel::{Build, ConfigError, Spec};

fn declare(names: &[String]) -> Result<(), String> {
    let provides: Vec<String> = names
        .iter()
        .map(|name| format!(r#"{{"name":"{name}","version":"1.0.0"}}"#))
        .collect();
    let text = format!(r#"{{"name":"p","provides":[{}]}}"#, provides.join(","));
    let manifest = json::parse(text.as_bytes()).unwrap();
    Spec::from_manifest(&manifest, Build::Fn(|_| Err(ConfigError(String::new()))))
        .map(drop)
        .map_err(|e| e.to_string())
}

#[test]
fn only_1024_distinct_service_names_can_be_declared() {
    let names: Vec<String> = (0..1024).map(|i| format!("service-{i}")).collect();
    declare(&names).unwrap();
    let error = declare(&["one-too-many".to_string()]).unwrap_err();
    assert!(error.contains("宣告過的服務名太多"), "{error}");
    declare(&names[..1]).unwrap();
}
