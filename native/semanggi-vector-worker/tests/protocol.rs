use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

fn request(id: &str, operation: &str, payload: Value) -> Value {
    json!({"protocolVersion": 1, "requestId": id, "operation": operation, "payload": payload})
}

#[test]
fn rejects_invalid_frames_and_recovers_until_shutdown() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_semanggi-vector-worker"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut exchange = |line: &str| -> Value {
        writeln!(input, "{line}").unwrap();
        input.flush().unwrap();
        let mut response = String::new();
        output.read_line(&mut response).unwrap();
        serde_json::from_str(&response).unwrap()
    };
    assert_eq!(exchange("{")["error"]["code"], "INVALID_FRAME");
    assert_eq!(
        exchange(&request("before", "health", json!({})).to_string())["error"]["code"],
        "HANDSHAKE_REQUIRED"
    );
    let mut wrong_version = request("version", "hello", json!({}));
    wrong_version["protocolVersion"] = json!(2);
    assert_eq!(
        exchange(&wrong_version.to_string())["error"]["code"],
        "UNSUPPORTED_VERSION"
    );
    assert_eq!(
        exchange(&request("bad", "hello", json!({"extra":true})).to_string())["error"]["code"],
        "INVALID_PAYLOAD"
    );
    assert_eq!(
        exchange(&request("unknown", "unknown", json!({})).to_string())["error"]["code"],
        "INVALID_FRAME"
    );
    let hello = exchange(&request("hello", "hello", json!({})).to_string());
    assert_eq!(hello["requestId"], "hello");
    assert_eq!(hello["result"]["modelStatus"], "unavailable");
    assert_eq!(exchange(&request("write", "embedUpsertBatch", json!({"generation":"g","operationId":"o","modelDigest":"d","records":[{"recordId":"r","contentHash":"h","recordVersion":0,"text":"secret"}]})).to_string())["error"]["code"], "INVALID_PAYLOAD");
    assert_eq!(exchange(&request("write", "embedUpsertBatch", json!({"generation":"g","operationId":"o","modelDigest":"d","records":[{"recordId":"r","contentHash":"h","recordVersion":1,"text":"secret"}]})).to_string())["error"]["code"], "MODEL_UNAVAILABLE");
    assert_eq!(exchange(&request("delete", "deleteBatch", json!({"generation":"g","operationId":"o","records":[{"recordId":"r","recordVersion":2,"contentHash":"h"}]})).to_string())["error"]["code"], "MODEL_UNAVAILABLE");
    assert_eq!(exchange(&request("delete", "deleteBatch", json!({"generation":"g","operationId":"o","records":[{"recordId":"r","recordVersion":2,"contentHash":""}]})).to_string())["error"]["code"], "INVALID_PAYLOAD");
    assert_eq!(
        exchange(&"x".repeat(1024 * 1024 + 1))["error"]["code"],
        "FRAME_TOO_LARGE"
    );
    assert_eq!(
        exchange(&request("after", "health", json!({})).to_string())["ok"],
        true
    );
    assert_eq!(
        exchange(&request("bye", "shutdown", json!({})).to_string())["ok"],
        true
    );
    drop(exchange);
    drop(input);
    assert!(child.wait().unwrap().success());
    let mut stderr = String::new();
    std::io::Read::read_to_string(&mut child.stderr.take().unwrap(), &mut stderr).unwrap();
    assert!(!stderr.contains("secret"));
}
