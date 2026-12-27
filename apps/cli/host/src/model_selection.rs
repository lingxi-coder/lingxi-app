//! Durable interactive model picks. SDK overrides remain session-scoped.
use lingxi_core::host::{HandleError, OrchestratorHandle};
use lingxi_core::types::utf16_json::Utf16JsonProjection;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub(crate) fn settings_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| memory::lingxi_md::user_config_dir(&home).join("settings.json"))
}

pub(crate) async fn apply(
    orchestrator: &dyn OrchestratorHandle,
    model: &str,
    profile: Option<&str>,
    settings_path: Option<&Path>,
) -> Result<(), HandleError> {
    let model_selection = Utf16JsonProjection::from(model);
    orchestrator
        .select_model(lingxi_core::host::ModelSelectionRequest::Select {
            source: model_selection,
            route_hint: profile.map(|profile| lingxi_core::host::ModelRouteAnchor {
                model: model.to_owned(),
                profile: Some(profile.to_owned()),
            }),
            origin: lingxi_core::host::ModelSelectionOrigin::Picker,
            validation: lingxi_core::host::ModelValidationMode::GzrAbortAfterFiveSeconds,
        })
        .await?;
    if let Some(path) = settings_path {
        if let Err(error) = remember_at(path, model, profile) {
            // The live switch has succeeded; a disk failure must not make the
            // UI claim the engine rejected the selection.
            tracing::warn!(%error, "could not persist the selected model");
        }
    }
    Ok(())
}

fn remember_at(path: &Path, model: &str, profile: Option<&str>) -> Result<(), String> {
    let qualified = profile.map_or_else(|| model.to_string(), |p| format!("{p}/{model}"));
    // Read the recents under the same lock as the final model selection.
    migrations::settings_update::transform_settings_with_before_publish(
        path,
        |config| {
            config.insert("model".into(), Value::String(qualified));
            if let Some(profile) = profile {
                let mut recents = match config.remove("recentModels") {
                    Some(Value::Array(list)) => list,
                    _ => Vec::new(),
                };
                recents.retain(|entry| entry.get("model").and_then(Value::as_str) != Some(model));
                recents.insert(0, json!({"provider": profile, "model": model}));
                recents.truncate(tui_core::recent_models::MAX_RECENT);
                config.insert("recentModels".into(), Value::Array(recents));
            }
            Ok(())
        },
        || {},
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_survive_reopen_without_losing_settings_or_provider() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("settings.json");
        std::fs::write(
            &path,
            r#"{"theme":"dark","permissions":{"defaultMode":"acceptEdits"}}"#,
        )
        .unwrap();
        remember_at(&path, "first", Some("provider-a")).unwrap();
        remember_at(&path, "latest", Some("provider-b")).unwrap();
        let saved = migrations::global_config::read_map(&path).unwrap();
        assert_eq!(saved["model"], "provider-b/latest");
        assert_eq!(
            saved["recentModels"][0],
            json!({"provider":"provider-b","model":"latest"})
        );
        assert_eq!(saved["theme"], "dark");
        assert_eq!(saved["permissions"]["defaultMode"], "acceptEdits");
        // This is the same SettingsJson shape the CLI startup loader reads.
        let settings: lingxi_core::settings::SettingsJson =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(settings.model.as_deref(), Some("provider-b/latest"));
    }

    #[test]
    fn simultaneous_picks_keep_all_recent_models_and_the_last_selection() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("settings.json");
        let barrier = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            for model in ["a", "b", "c", "d"] {
                let (path, barrier) = (&path, &barrier);
                scope.spawn(move || {
                    barrier.wait();
                    remember_at(path, model, Some("provider")).unwrap();
                });
            }
        });
        let saved = migrations::settings_update::read_settings_map(&path).unwrap();
        let models = saved["recentModels"].as_array().unwrap();
        assert_eq!(models.len(), 4);
        assert_eq!(
            saved["model"],
            format!("provider/{}", models[0]["model"].as_str().unwrap())
        );
    }

    #[test]
    fn invalid_settings_are_not_destroyed_by_a_model_pick() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("settings.json");
        std::fs::write(&path, "invalid json").unwrap();
        assert!(remember_at(&path, "latest", None).is_err());
        assert_eq!(std::fs::read_to_string(path).unwrap(), "invalid json");
    }
}
