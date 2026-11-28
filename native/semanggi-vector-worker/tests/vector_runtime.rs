use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
};

struct Worker {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}
impl Worker {
    fn open(model: &str, directory: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_semanggi-vector-worker"))
            .env("SEMANGGI_MODEL_DIR", model)
            .env("SEMANGGI_VECTOR_DIR", directory)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        Self {
            input: child.stdin.take().unwrap(),
            output: BufReader::new(child.stdout.take().unwrap()),
            child,
        }
    }
    fn request(&mut self, operation: &str, payload: Value) -> Value {
        writeln!(self.input, "{}", json!({"protocolVersion":1,"requestId":operation,"operation":operation,"payload":payload})).unwrap();
        self.input.flush().unwrap();
        let mut line = String::new();
        assert!(self.output.read_line(&mut line).unwrap() > 0);
        serde_json::from_str(&line).unwrap()
    }
    fn stop(mut self) {
        assert_eq!(self.request("shutdown", json!({}))["ok"], true);
        assert!(self.child.wait().unwrap().success());
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[test]
#[ignore = "requires verified local model and ONNX Runtime"]
fn persists_index_and_rejects_stale_upsert_after_delete() {
    let model =
        std::env::var("SEMANGGI_TEST_MODEL_DIR").expect("verified model directory required");
    let directory = std::env::temp_dir().join(format!(
        "semanggi-worker-integration-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&directory);
    let text = "Dokumen riset tentang pepohonan dan hutan.";
    let hash = format!("{:x}", Sha256::digest(text.as_bytes()));
    let mut worker = Worker::open(&model, &directory);
    let hello = worker.request("hello", json!({}));
    assert_eq!(hello["result"]["modelStatus"], "ready");
    let digest = hello["result"]["modelDigest"].as_str().unwrap();
    let upsert = json!({"generation":"g","operationId":"upsert","modelDigest":digest,"records":[{"recordId":"r","recordVersion":1,"contentHash":hash,"text":text}]});
    assert_eq!(
        worker.request("embedUpsertBatch", upsert.clone())["ok"],
        true
    );
    let query = json!({"generation":"g","modelDigest":digest,"query":text,"limit":10});
    assert_eq!(
        worker.request("search", query.clone())["result"]["records"][0]["recordId"],
        "r"
    );
    let scoped = json!({"generation":"g","modelDigest":digest,"query":text,"limit":10,"allowedRecordIds":["other"]});
    assert!(worker.request("search", scoped)["result"]["records"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(worker.request("deleteBatch", json!({"generation":"g","operationId":"delete","records":[{"recordId":"r","recordVersion":2,"contentHash":hash}]}))["ok"], true);
    assert_eq!(
        worker.request("embedUpsertBatch", upsert.clone())["ok"],
        false
    );
    worker.stop();
    let mut worker = Worker::open(&model, &directory);
    assert_eq!(
        worker.request("hello", json!({}))["result"]["modelStatus"],
        "ready"
    );
    assert!(worker.request("search", query)["result"]["records"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(worker.request("embedUpsertBatch", upsert)["ok"], false);
    worker.stop();
    fs::remove_dir_all(directory).unwrap();
}
