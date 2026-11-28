use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

pub const MANIFEST: &[u8] = include_bytes!("../model-manifest.json");

pub fn digest() -> String {
    format!("sha256:{:x}", Sha256::digest(MANIFEST))
}

fn hash_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

pub fn read_verified(directory: &Path, name: &str, max_bytes: u64) -> Result<Vec<u8>, ()> {
    let manifest: Value = serde_json::from_slice(MANIFEST).map_err(|_| ())?;
    let expected = manifest["artifacts"]
        .get(name)
        .and_then(Value::as_str)
        .ok_or(())?;
    if ![
        "model_optimized.onnx",
        "tokenizer.json",
        "config.json",
        "tokenizer_config.json",
        "special_tokens_map.json",
    ]
    .contains(&name)
    {
        return Err(());
    }
    let file = File::open(directory.join(name)).map_err(|_| ())?;
    if file.metadata().map_err(|_| ())?.len() > max_bytes {
        return Err(());
    }
    let mut bytes = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.len() as u64 > max_bytes || format!("{:x}", Sha256::digest(&bytes)) != expected {
        return Err(());
    }
    Ok(bytes)
}

pub fn verify(directory: &Path) -> bool {
    verify_manifest(directory, MANIFEST)
}

fn verify_manifest(directory: &Path, data: &[u8]) -> bool {
    let Ok(manifest) = serde_json::from_slice::<Value>(data) else {
        return false;
    };
    let Some(artifacts) = manifest["artifacts"].as_object() else {
        return false;
    };
    let names = [
        "model_optimized.onnx",
        "tokenizer.json",
        "config.json",
        "tokenizer_config.json",
        "special_tokens_map.json",
    ];
    artifacts.len() == names.len()
        && names.iter().all(|name| {
            artifacts
                .get(*name)
                .and_then(Value::as_str)
                .is_some_and(|expected| {
                    hash_file(&directory.join(name)).is_ok_and(|actual| actual == expected)
                })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_or_modified_artifacts_are_rejected() {
        let dir = std::env::temp_dir().join(format!("semanggi-model-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let names = [
            "model_optimized.onnx",
            "tokenizer.json",
            "config.json",
            "tokenizer_config.json",
            "special_tokens_map.json",
        ];
        let expected = format!("{:x}", Sha256::digest(b"fixture"));
        let artifacts: serde_json::Map<String, Value> = names
            .iter()
            .map(|name| (name.to_string(), Value::String(expected.clone())))
            .collect();
        let manifest = serde_json::to_vec(&serde_json::json!({ "artifacts": artifacts })).unwrap();
        assert!(!verify_manifest(&dir, &manifest));
        for name in names {
            std::fs::write(dir.join(name), b"fixture").unwrap();
        }
        assert!(verify_manifest(&dir, &manifest));
        std::fs::write(dir.join("config.json"), b"tampered").unwrap();
        assert!(!verify_manifest(&dir, &manifest));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
