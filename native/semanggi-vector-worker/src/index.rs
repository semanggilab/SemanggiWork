use arrow_array::{
    types::Float32Type, Array, BooleanArray, FixedSizeListArray, Float32Array, RecordBatch,
    RecordBatchIterator, StringArray, UInt64Array,
};
use arrow_schema::{DataType, Field, Schema};
use futures::TryStreamExt;
use lancedb::{
    index::Index as TableIndex,
    query::{ExecutableQuery, QueryBase},
    table::OptimizeAction,
    Table,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};

#[derive(Clone, Debug)]
pub struct Record {
    pub id: String,
    pub version: u64,
    pub hash: String,
    pub deleted: bool,
    pub vector: Vec<f32>,
}

pub struct Index {
    root: PathBuf,
    model_digest: String,
    _lock: File,
    writes_since_maintenance: u32,
    maintenance_every: u32,
    vector_index_min_rows: usize,
    vector_index_rows: usize,
}

const MAINTENANCE_EVERY: u32 = 64;
const VECTOR_INDEX_MIN_ROWS: usize = 4096;

fn schema() -> Arc<Schema> {
    Arc::new(Schema::new(vec![
        Field::new("record_id", DataType::Utf8, false),
        Field::new("record_version", DataType::UInt64, false),
        Field::new("content_hash", DataType::Utf8, false),
        Field::new("deleted", DataType::Boolean, false),
        Field::new(
            "vector",
            DataType::FixedSizeList(Arc::new(Field::new("item", DataType::Float32, true)), 384),
            false,
        ),
    ]))
}

impl Index {
    pub fn open(root: &Path, model_digest: &str) -> Result<Self, ()> {
        if model_digest.is_empty() {
            return Err(());
        }
        fs::create_dir_all(root).map_err(|_| ())?;
        let root = fs::canonicalize(root).map_err(|_| ())?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(root.join("writer.lock"))
            .map_err(|_| ())?;
        lock.try_lock().map_err(|_| ())?;
        Ok(Self {
            root,
            model_digest: model_digest.to_owned(),
            _lock: lock,
            writes_since_maintenance: 0,
            maintenance_every: MAINTENANCE_EVERY,
            vector_index_min_rows: VECTOR_INDEX_MIN_ROWS,
            vector_index_rows: 0,
        })
    }

    /// Best-effort: the write already committed, and search stays correct (just slower) without indexes.
    async fn maintain(&mut self, table: &Table) {
        let Ok(indices) = table.list_indices().await else {
            return;
        };
        let has = |column: &str| {
            indices
                .iter()
                .any(|index| index.columns.iter().any(|name| name == column))
        };
        if !has("record_id") {
            let _ = table
                .create_index(&["record_id"], TableIndex::BTree(Default::default()))
                .execute()
                .await;
        }
        let rows = table.count_rows(None).await.unwrap_or(0);
        // Train once the table is big enough, and again after it doubles so partitions stay balanced.
        let has_vector = has("vector");
        if rows >= self.vector_index_min_rows
            && (!has_vector || (self.vector_index_rows > 0 && rows >= self.vector_index_rows * 2))
        {
            let built = table
                .create_index(&["vector"], TableIndex::IvfFlat(Default::default()))
                .replace(true)
                .execute()
                .await;
            if built.is_ok() {
                self.vector_index_rows = rows;
            }
        } else if has_vector && self.vector_index_rows == 0 {
            self.vector_index_rows = rows;
        }
        let _ = table.optimize(OptimizeAction::All).await;
    }

    async fn table(&self, generation: &str) -> Result<Table, ()> {
        if generation.is_empty() {
            return Err(());
        }
        let name = format!("{:x}", Sha256::digest(generation.as_bytes()));
        let path = self.root.join(name);
        fs::create_dir_all(&path).map_err(|_| ())?;
        let marker = path.join("model-digest");
        match fs::read_to_string(&marker) {
            Ok(value) if value == self.model_digest => {}
            Ok(_) => return Err(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if path.join("chunks.lance").exists() {
                    return Err(());
                }
                let mut file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(marker)
                    .map_err(|_| ())?;
                file.write_all(self.model_digest.as_bytes())
                    .map_err(|_| ())?;
                file.sync_all().map_err(|_| ())?;
                #[cfg(unix)]
                File::open(&path)
                    .and_then(|directory| directory.sync_all())
                    .map_err(|_| ())?;
            }
            Err(_) => return Err(()),
        }
        let uri = path.to_str().ok_or(())?;
        let db = lancedb::connect(uri).execute().await.map_err(|_| ())?;
        let names = db.table_names().execute().await.map_err(|_| ())?;
        if names.iter().any(|name| name == "chunks") {
            db.open_table("chunks").execute().await.map_err(|_| ())
        } else {
            db.create_empty_table("chunks", schema())
                .execute()
                .await
                .map_err(|_| ())
        }
    }

    pub async fn write(&mut self, generation: &str, records: &[Record]) -> Result<Vec<Record>, ()> {
        if records.is_empty()
            || records.iter().any(|r| {
                r.id.is_empty()
                    || r.version == 0
                    || r.vector.len() != 384
                    || r.vector.iter().any(|v| !v.is_finite())
            })
        {
            return Err(());
        }
        if records.iter().map(|r| &r.id).collect::<HashSet<_>>().len() != records.len() {
            return Err(());
        }
        let table = self.table(generation).await?;
        let filter = records
            .iter()
            .map(|r| format!("'{}'", r.id.replace('\'', "''")))
            .collect::<Vec<_>>()
            .join(",");
        let batches = table
            .query()
            .only_if(format!("record_id IN ({filter})"))
            .execute()
            .await
            .map_err(|_| ())?
            .try_collect::<Vec<_>>()
            .await
            .map_err(|_| ())?;
        let mut old = HashMap::new();
        for batch in batches {
            let ids = batch
                .column_by_name("record_id")
                .ok_or(())?
                .as_any()
                .downcast_ref::<StringArray>()
                .ok_or(())?;
            let versions = batch
                .column_by_name("record_version")
                .ok_or(())?
                .as_any()
                .downcast_ref::<UInt64Array>()
                .ok_or(())?;
            let hashes = batch
                .column_by_name("content_hash")
                .ok_or(())?
                .as_any()
                .downcast_ref::<StringArray>()
                .ok_or(())?;
            let deleted = batch
                .column_by_name("deleted")
                .ok_or(())?
                .as_any()
                .downcast_ref::<BooleanArray>()
                .ok_or(())?;
            for i in 0..batch.num_rows() {
                if ids.is_null(i)
                    || versions.is_null(i)
                    || hashes.is_null(i)
                    || deleted.is_null(i)
                    || old
                        .insert(
                            ids.value(i).to_string(),
                            (
                                versions.value(i),
                                hashes.value(i).to_string(),
                                deleted.value(i),
                            ),
                        )
                        .is_some()
                {
                    return Err(());
                }
            }
        }
        let mut normalized = records.to_vec();
        for record in &mut normalized {
            if record.deleted && record.hash.is_empty() {
                if let Some((_, hash, _)) = old.get(&record.id) {
                    record.hash = hash.clone();
                }
            }
            if !record.deleted && record.hash.is_empty() {
                return Err(());
            }
            if let Some((version, hash, deleted)) = old.get(&record.id) {
                if record.version < *version
                    || (record.version == *version
                        && (record.hash != *hash || record.deleted != *deleted))
                {
                    return Err(());
                }
            }
        }
        let records = normalized.as_slice();
        let data = RecordBatch::try_new(
            schema(),
            vec![
                Arc::new(StringArray::from_iter_values(
                    records.iter().map(|r| r.id.as_str()),
                )),
                Arc::new(UInt64Array::from_iter_values(
                    records.iter().map(|r| r.version),
                )),
                Arc::new(StringArray::from_iter_values(
                    records.iter().map(|r| r.hash.as_str()),
                )),
                Arc::new(BooleanArray::from_iter(
                    records.iter().map(|r| Some(r.deleted)),
                )),
                Arc::new(
                    FixedSizeListArray::from_iter_primitive::<Float32Type, _, _>(
                        records
                            .iter()
                            .map(|r| Some(r.vector.iter().copied().map(Some).collect::<Vec<_>>())),
                        384,
                    ),
                ),
            ],
        )
        .map_err(|_| ())?;
        let input = Box::new(RecordBatchIterator::new(
            vec![Ok(data)].into_iter(),
            schema(),
        ));
        let mut merge = table.merge_insert(&["record_id"]);
        merge
            .when_matched_update_all(Some(
                "source.record_version > target.record_version".to_string(),
            ))
            .when_not_matched_insert_all();
        merge.execute(input).await.map_err(|_| ())?;
        self.writes_since_maintenance += 1;
        if self.writes_since_maintenance >= self.maintenance_every {
            self.writes_since_maintenance = 0;
            self.maintain(&table).await;
        }
        Ok(normalized)
    }

    pub async fn search(
        &mut self,
        generation: &str,
        vector: &[f32],
        limit: usize,
        allowed: Option<&[String]>,
    ) -> Result<Vec<(String, u64, String, f32)>, ()> {
        if vector.len() != 384 || vector.iter().any(|v| !v.is_finite()) || limit == 0 || limit > 100
        {
            return Err(());
        }
        if allowed.is_some_and(|ids| {
            ids.is_empty() || ids.len() > 4096 || ids.iter().any(|id| id.is_empty())
        }) {
            return Err(());
        }
        let filter = match allowed {
            Some(ids) => format!(
                "deleted = false AND record_id IN ({})",
                ids.iter()
                    .map(|id| format!("'{}'", id.replace('\'', "''")))
                    .collect::<Vec<_>>()
                    .join(",")
            ),
            None => "deleted = false".to_string(),
        };
        let table = self.table(generation).await?;
        let batches = table
            .query()
            .only_if(filter)
            .limit(limit)
            .nearest_to(vector)
            .map_err(|_| ())?
            .execute()
            .await
            .map_err(|_| ())?
            .try_collect::<Vec<_>>()
            .await
            .map_err(|_| ())?;
        let mut result = Vec::new();
        for batch in batches {
            let ids = batch
                .column_by_name("record_id")
                .ok_or(())?
                .as_any()
                .downcast_ref::<StringArray>()
                .ok_or(())?;
            let versions = batch
                .column_by_name("record_version")
                .ok_or(())?
                .as_any()
                .downcast_ref::<UInt64Array>()
                .ok_or(())?;
            let hashes = batch
                .column_by_name("content_hash")
                .ok_or(())?
                .as_any()
                .downcast_ref::<StringArray>()
                .ok_or(())?;
            let distances = batch
                .column_by_name("_distance")
                .ok_or(())?
                .as_any()
                .downcast_ref::<Float32Array>()
                .ok_or(())?;
            for i in 0..batch.num_rows() {
                result.push((
                    ids.value(i).to_string(),
                    versions.value(i),
                    hashes.value(i).to_string(),
                    distances.value(i),
                ));
            }
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maintenance_builds_indexes_and_keeps_search_correct() {
        let root = std::env::temp_dir().join(format!("semanggi-index-maint-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let mut index = Index::open(&root, "model-digest").unwrap();
        index.maintenance_every = 2;
        index.vector_index_min_rows = 512;
        let vector = |n: usize| -> Vec<f32> {
            (0..384)
                .map(|k| (((n * 31 + k * 17) % 97) as f32 - 48.0) / 48.0 + (n as f32) * 0.001)
                .collect()
        };
        for batch in 0..8 {
            let records: Vec<Record> = (0..128)
                .map(|i| Record {
                    id: format!("r{}", batch * 128 + i),
                    version: 1,
                    hash: "h".into(),
                    deleted: false,
                    vector: vector(batch * 128 + i),
                })
                .collect();
            rt.block_on(index.write("generation", &records)).unwrap();
        }
        let table = rt.block_on(index.table("generation")).unwrap();
        let columns: Vec<String> = rt
            .block_on(table.list_indices())
            .unwrap()
            .into_iter()
            .flat_map(|config| config.columns)
            .collect();
        assert!(columns.iter().any(|c| c == "record_id"));
        assert!(columns.iter().any(|c| c == "vector"));
        let hits = rt
            .block_on(index.search("generation", &vector(700), 5, None))
            .unwrap();
        assert_eq!(hits.first().map(|hit| hit.0.as_str()), Some("r700"));
        let mut tombstone = Record {
            id: "r700".into(),
            version: 2,
            hash: "h".into(),
            deleted: true,
            vector: vec![0.0; 384],
        };
        rt.block_on(index.write("generation", &[tombstone.clone()]))
            .unwrap();
        assert!(rt
            .block_on(index.search("generation", &vector(700), 5, None))
            .unwrap()
            .iter()
            .all(|hit| hit.0 != "r700"));
        tombstone.version = 1;
        tombstone.deleted = false;
        assert!(rt.block_on(index.write("generation", &[tombstone])).is_err());
        drop(table);
        drop(index);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_stale_writes_and_keeps_tombstones_after_restart() {
        let root = std::env::temp_dir().join(format!("semanggi-index-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let mut index = Index::open(&root, "model-digest").unwrap();
        assert!(Index::open(&root, "model-digest").is_err());
        let mut row = Record {
            id: "one".into(),
            version: 1,
            hash: "hash".into(),
            deleted: false,
            vector: vec![1.0; 384],
        };
        rt.block_on(index.write("generation", &[row.clone()]))
            .unwrap();
        assert_eq!(
            rt.block_on(index.search("generation", &row.vector, 10, None))
                .unwrap()
                .len(),
            1
        );
        row.version = 2;
        row.deleted = true;
        row.vector = vec![0.0; 384];
        rt.block_on(index.write("generation", &[row.clone()]))
            .unwrap();
        drop(index);
        let mut index = Index::open(&root, "model-digest").unwrap();
        let mut stale = row.clone();
        stale.version = 1;
        stale.deleted = false;
        stale.vector = vec![1.0; 384];
        assert!(rt.block_on(index.write("generation", &[stale])).is_err());
        assert!(rt
            .block_on(index.search("generation", &[1.0; 384], 10, None))
            .unwrap()
            .is_empty());
        rt.block_on(index.write("generation", &[row])).unwrap();
        drop(index);
        let mut other = Index::open(&root, "different-model").unwrap();
        assert!(rt
            .block_on(other.search("generation", &[1.0; 384], 10, None))
            .is_err());
        drop(other);
        fs::remove_dir_all(root).unwrap();
    }
}
