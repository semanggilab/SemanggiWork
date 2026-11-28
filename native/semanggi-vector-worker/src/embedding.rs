use fastembed::{
    InitOptionsUserDefined, Pooling, QuantizationMode, TextEmbedding, TokenizerFiles,
    UserDefinedEmbeddingModel,
};
use std::path::Path;

pub fn load(directory: &Path) -> Result<TextEmbedding, ()> {
    let model = crate::model::read_verified(directory, "model_optimized.onnx", 250_000_000)?;
    let tokenizer_files = TokenizerFiles {
        tokenizer_file: crate::model::read_verified(directory, "tokenizer.json", 20_000_000)?,
        config_file: crate::model::read_verified(directory, "config.json", 1_000_000)?,
        special_tokens_map_file: crate::model::read_verified(
            directory,
            "special_tokens_map.json",
            1_000_000,
        )?,
        tokenizer_config_file: crate::model::read_verified(
            directory,
            "tokenizer_config.json",
            1_000_000,
        )?,
    };
    let model = UserDefinedEmbeddingModel::new(model, tokenizer_files)
        .with_pooling(Pooling::Mean)
        .with_quantization(QuantizationMode::Static);
    TextEmbedding::try_new_from_user_defined(
        model,
        InitOptionsUserDefined::new().with_intra_threads(1),
    )
    .map_err(|_| ())
}

pub fn self_test(directory: &Path) -> bool {
    let Ok(mut model) = load(directory) else {
        return false;
    };
    let Ok(vectors) = model.embed(["Semanggi local embedding test"], None) else {
        return false;
    };
    vectors.len() == 1 && vectors[0].len() == 384 && vectors[0].iter().all(|v| v.is_finite())
}
