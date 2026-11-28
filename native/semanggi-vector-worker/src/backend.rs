use crate::{
    embedding,
    index::{Index, Record},
    model,
};
use fastembed::TextEmbedding;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

pub struct Backend {
    model: TextEmbedding,
    index: Index,
    runtime: tokio::runtime::Runtime,
}

impl Backend {
    pub fn open(model_dir: &Path, index_dir: &Path) -> Result<Self, ()> {
        let index = Index::open(index_dir, &model::digest())?;
        let model = embedding::load(model_dir)?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| ())?;
        Ok(Self {
            model,
            index,
            runtime,
        })
    }

    pub fn run(&mut self, operation: &str, payload: &Value) -> Result<Value, ()> {
        let generation = payload["generation"].as_str().ok_or(())?;
        let digest = model::digest();
        match operation {
            "embedUpsertBatch" => {
                if payload["modelDigest"].as_str() != Some(digest.as_str()) {
                    return Err(());
                }
                let entries = payload["records"].as_array().ok_or(())?;
                let texts: Vec<&str> = entries
                    .iter()
                    .map(|r| r["text"].as_str().ok_or(()))
                    .collect::<Result<_, _>>()?;
                for (item, text) in entries.iter().zip(&texts) {
                    let hash = format!("{:x}", Sha256::digest(text.as_bytes()));
                    let supplied = item["contentHash"].as_str().ok_or(())?;
                    if supplied.strip_prefix("sha256:").unwrap_or(supplied) != hash {
                        return Err(());
                    }
                }
                let vectors = self.model.embed(&texts, None).map_err(|_| ())?;
                if vectors.len() != entries.len() {
                    return Err(());
                }
                let records: Vec<Record> = entries
                    .iter()
                    .zip(vectors)
                    .map(|(entry, vector)| {
                        Ok(Record {
                            id: entry["recordId"].as_str().ok_or(())?.to_owned(),
                            version: entry["recordVersion"].as_u64().ok_or(())?,
                            hash: entry["contentHash"].as_str().ok_or(())?.to_owned(),
                            deleted: false,
                            vector,
                        })
                    })
                    .collect::<Result<_, ()>>()?;
                let written = self
                    .runtime
                    .block_on(self.index.write(generation, &records))?;
                Ok(
                    json!({"generation":generation,"operationId":payload["operationId"],"modelDigest":digest,
                    "records":written.iter().map(|r| json!({"recordId":r.id,"recordVersion":r.version,"contentHash":r.hash,"status":"applied"})).collect::<Vec<_>>() }),
                )
            }
            "deleteBatch" => {
                let entries = payload["records"].as_array().ok_or(())?;
                let records: Vec<Record> = entries
                    .iter()
                    .map(|entry| {
                        Ok(Record {
                            id: entry["recordId"].as_str().ok_or(())?.to_owned(),
                            version: entry["recordVersion"].as_u64().ok_or(())?,
                            hash: entry["contentHash"].as_str().unwrap_or_default().to_owned(),
                            deleted: true,
                            vector: vec![0.0; 384],
                        })
                    })
                    .collect::<Result<_, ()>>()?;
                let written = self
                    .runtime
                    .block_on(self.index.write(generation, &records))?;
                Ok(
                    json!({"generation":generation,"operationId":payload["operationId"],"modelDigest":digest,
                    "records":written.iter().map(|r| json!({"recordId":r.id,"recordVersion":r.version,"contentHash":r.hash,"status":"deleted"})).collect::<Vec<_>>() }),
                )
            }
            "search" => {
                if payload["modelDigest"].as_str() != Some(digest.as_str()) {
                    return Err(());
                }
                let query = payload["query"].as_str().ok_or(())?;
                let vectors = self.model.embed([query], None).map_err(|_| ())?;
                let limit = payload["limit"].as_u64().ok_or(())? as usize;
                let allowed = match payload.get("allowedRecordIds") {
                    Some(value) => Some(
                        value
                            .as_array()
                            .ok_or(())?
                            .iter()
                            .map(|v| v.as_str().map(str::to_owned).ok_or(()))
                            .collect::<Result<Vec<_>, _>>()?,
                    ),
                    None => None,
                };
                let hits = self.runtime.block_on(self.index.search(
                    generation,
                    vectors.first().ok_or(())?,
                    limit,
                    allowed.as_deref(),
                ))?;
                Ok(
                    json!({"generation":generation,"modelDigest":digest,"records":hits.into_iter().map(|(id,version,hash,distance)|json!({"recordId":id,"recordVersion":version,"contentHash":hash,"distance":distance})).collect::<Vec<_>>() }),
                )
            }
            "flush" => Ok(json!({"generation":generation,"modelDigest":digest})),
            _ => Err(()),
        }
    }
}
