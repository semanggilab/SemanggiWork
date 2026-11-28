use serde_json::{json, Value};
mod backend;
mod embedding;
mod index;
mod model;
use std::io::{self, BufRead, Write};

const MAX_FRAME: usize = 1024 * 1024;
const OPERATIONS: &[&str] = &[
    "hello",
    "health",
    "embedUpsertBatch",
    "deleteBatch",
    "search",
    "flush",
    "shutdown",
];

fn object(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|o| o.len() == keys.len() && keys.iter().all(|k| o.contains_key(*k)))
}
fn nonempty(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !s.is_empty())
}
fn string_limit(value: &Value, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|s| !s.is_empty() && s.chars().count() <= max)
}
fn version(value: &Value) -> bool {
    value.as_u64().is_some_and(|v| v > 0)
}
fn records(value: &Value, max: usize, upsert: bool) -> bool {
    value.as_array().is_some_and(|records| {
        !records.is_empty()
            && records.len() <= max
            && records.iter().all(|r| {
                let keys: &[&str] = if upsert {
                    &["recordId", "contentHash", "recordVersion", "text"]
                } else {
                    &["recordId", "recordVersion"]
                };
                (object(r, keys)
                    || (!upsert
                        && object(r, &["recordId", "recordVersion", "contentHash"])
                        && nonempty(&r["contentHash"])))
                    && nonempty(&r["recordId"])
                    && version(&r["recordVersion"])
                    && (!upsert
                        || (nonempty(&r["contentHash"]) && string_limit(&r["text"], 262144)))
            })
    })
}
fn valid_payload(op: &str, p: &Value) -> bool {
    match op {
        "hello" | "health" | "shutdown" => object(p, &[]),
        "flush" => object(p, &["generation"]) && nonempty(&p["generation"]),
        "embedUpsertBatch" => {
            object(p, &["generation", "operationId", "modelDigest", "records"])
                && nonempty(&p["generation"])
                && nonempty(&p["operationId"])
                && nonempty(&p["modelDigest"])
                && records(&p["records"], 32, true)
        }
        "deleteBatch" => {
            object(p, &["generation", "operationId", "records"])
                && nonempty(&p["generation"])
                && nonempty(&p["operationId"])
                && records(&p["records"], 128, false)
        }
        "search" => {
            (object(p, &["generation", "modelDigest", "query", "limit"])
                || (object(
                    p,
                    &[
                        "generation",
                        "modelDigest",
                        "query",
                        "limit",
                        "allowedRecordIds",
                    ],
                ) && p["allowedRecordIds"].as_array().is_some_and(|ids| {
                    !ids.is_empty() && ids.len() <= 4096 && ids.iter().all(nonempty)
                })))
                && nonempty(&p["generation"])
                && nonempty(&p["modelDigest"])
                && string_limit(&p["query"], 16384)
                && p["limit"].as_u64().is_some_and(|n| (1..=100).contains(&n))
        }
        _ => false,
    }
}
fn error(id: &str, op: &str, code: &str, message: &str) -> Value {
    json!({"protocolVersion":1,"requestId":id,"operation":op,"ok":false,"error":{"code":code,"message":message,"retryable":matches!(code, "MODEL_UNAVAILABLE" | "OPERATION_REJECTED")}})
}
fn process(
    frame: &[u8],
    greeted: &mut bool,
    model_verified: bool,
    backend: &mut Option<backend::Backend>,
) -> (Value, bool) {
    let parsed = serde_json::from_slice::<Value>(frame);
    let v = match parsed {
        Ok(v) => v,
        Err(_) => {
            return (
                error("invalid", "health", "INVALID_FRAME", "Invalid JSON frame"),
                false,
            )
        }
    };
    let id = v["requestId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("invalid");
    let op = v["operation"]
        .as_str()
        .filter(|s| OPERATIONS.contains(s))
        .unwrap_or("health");
    if !object(
        &v,
        &["protocolVersion", "requestId", "operation", "payload"],
    ) || !nonempty(&v["requestId"])
        || !v["operation"]
            .as_str()
            .is_some_and(|s| OPERATIONS.contains(&s))
    {
        return (
            error(
                id,
                op,
                "INVALID_FRAME",
                "Invalid request envelope or operation",
            ),
            false,
        );
    }
    if v["protocolVersion"].as_u64() != Some(1) {
        return (
            error(
                id,
                op,
                "UNSUPPORTED_VERSION",
                "Unsupported protocol version",
            ),
            false,
        );
    }
    if !valid_payload(op, &v["payload"]) {
        return (
            error(id, op, "INVALID_PAYLOAD", "Invalid operation payload"),
            false,
        );
    }
    if op != "hello" && !*greeted {
        return (
            error(id, op, "HANDSHAKE_REQUIRED", "Send hello first"),
            false,
        );
    }
    let result = match op {
        "hello" => {
            *greeted = true;
            json!({"protocolVersion":1,"modelDigest":if backend.is_some() { Some(model::digest()) } else { None },"expectedModelDigest":model::digest(),"dimensions":384,"operations":if backend.is_some() { OPERATIONS } else { &["hello", "health", "shutdown"] },"maxFrameBytes":MAX_FRAME,"maxUpsertRecords":32,"maxDeleteRecords":128,"modelStatus":if backend.is_some() { "ready" } else if model_verified { "backend_unavailable" } else { "unavailable" }})
        }
        "health" => json!({"status":if backend.is_some() { "ready" } else { "model_unavailable" }}),
        "shutdown" => json!({}),
        _ => {
            let Some(worker) = backend.as_mut() else {
                return (
                    error(
                        id,
                        op,
                        "MODEL_UNAVAILABLE",
                        "Vector backend is not configured",
                    ),
                    false,
                );
            };
            match worker.run(op, &v["payload"]) {
                Ok(result) => result,
                Err(()) => {
                    return (
                        error(
                            id,
                            op,
                            "OPERATION_REJECTED",
                            "Vector operation was rejected",
                        ),
                        false,
                    )
                }
            }
        }
    };
    (
        json!({"protocolVersion":1,"requestId":id,"operation":op,"ok":true,"result":result}),
        op == "shutdown",
    )
}
fn main() -> io::Result<()> {
    std::panic::set_hook(Box::new(|_| eprintln!("worker runtime failure")));
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--self-test-embedding"))
    {
        let ok = std::env::var_os("SEMANGGI_MODEL_DIR").is_some_and(|path| {
            std::panic::catch_unwind(|| embedding::self_test(std::path::Path::new(&path)))
                .unwrap_or(false)
        });
        println!(
            "{}",
            json!({"ok":ok,"dimensions":384,"modelDigest":model::digest()})
        );
        if !ok {
            std::process::exit(1);
        }
        return Ok(());
    }
    let stdin = io::stdin();
    let mut input = stdin.lock();
    let mut out = io::BufWriter::new(io::stdout().lock());
    let mut greeted = false;
    let model_dir = std::env::var_os("SEMANGGI_MODEL_DIR");
    let vector_dir = std::env::var_os("SEMANGGI_VECTOR_DIR");
    let mut backend = match (&model_dir, &vector_dir) {
        (Some(model_dir), Some(vector_dir)) => std::panic::catch_unwind(|| {
            backend::Backend::open(
                std::path::Path::new(model_dir),
                std::path::Path::new(vector_dir),
            )
        })
        .ok()
        .and_then(Result::ok),
        _ => None,
    };
    let model_verified = backend.is_some()
        || (vector_dir.is_none()
            && model_dir
                .as_ref()
                .is_some_and(|path| model::verify(std::path::Path::new(path))));
    loop {
        let mut frame = Vec::new();
        let mut oversized = false;
        loop {
            let buf = input.fill_buf()?;
            if buf.is_empty() {
                break;
            }
            let n = buf
                .iter()
                .position(|b| *b == b'\n')
                .map_or(buf.len(), |i| i + 1);
            if frame.len() + n > MAX_FRAME + usize::from(buf[n - 1] == b'\n') {
                oversized = true;
            }
            if !oversized {
                frame.extend_from_slice(&buf[..n]);
            }
            let end = buf[n - 1] == b'\n';
            input.consume(n);
            if end {
                break;
            }
        }
        if frame.is_empty() && !oversized {
            break;
        }
        let (response, stop) = if oversized {
            (
                error(
                    "invalid",
                    "health",
                    "FRAME_TOO_LARGE",
                    "Frame exceeds limit",
                ),
                false,
            )
        } else {
            process(&frame, &mut greeted, model_verified, &mut backend)
        };
        serde_json::to_writer(&mut out, &response)?;
        writeln!(out)?;
        out.flush()?;
        if stop {
            break;
        }
    }
    Ok(())
}
