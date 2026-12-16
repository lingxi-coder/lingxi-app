//! CLI-owned telemetry identity and the lifetime of one submitted request.

use std::collections::BTreeMap;
use telemetry::otel::{Attributes, ConfigValue, ConfigValueSource, OtelConfig};

pub(crate) fn resolve_config(managed: &BTreeMap<String, String>) -> OtelConfig {
    config_from_lookup(|key| {
        managed
            .get(key)
            .map(|value| ConfigValue {
                value: value.clone(),
                source: ConfigValueSource::Managed,
            })
            .or_else(|| {
                std::env::var(key).ok().map(|value| ConfigValue {
                    value,
                    source: ConfigValueSource::Runtime,
                })
            })
    })
}

fn config_from_lookup(get: impl Fn(&str) -> Option<ConfigValue>) -> OtelConfig {
    let mut config = OtelConfig::from_lookup_with_source(|key| {
        let value = get(key);
        if key == "OTEL_SERVICE_NAME"
            && value
                .as_ref()
                .is_none_or(|value| value.value.trim().is_empty())
        {
            Some(ConfigValue {
                value: "lingxi-cli".into(),
                source: ConfigValueSource::Runtime,
            })
        } else {
            value
        }
    });

    // Older pinned exporters also merge raw process credentials. Disable
    // only the conflicted signal instead of sending to a different collector.
    for signal in [&mut config.metrics, &mut config.logs, &mut config.traces] {
        let prefix = format!("OTEL_EXPORTER_OTLP_{}", signal.signal.otlp_infix());
        let generic = get("OTEL_EXPORTER_OTLP_ENDPOINT");
        let per = get(&format!("{prefix}_ENDPOINT"));
        let destination = if signal.endpoint_is_signal_specific {
            &per
        } else {
            &generic
        };
        let tier = destination
            .as_ref()
            .map_or(ConfigValueSource::Runtime, |v| v.source);
        let mut conflict = false;
        for suffix in ["HEADERS", "CLIENT_KEY", "CLIENT_CERTIFICATE", "CERTIFICATE"] {
            let per_key = format!("{prefix}_{suffix}");
            let base_key = format!("OTEL_EXPORTER_OTLP_{suffix}");
            let specific = get(&per_key);
            let shared = get(&base_key);
            let cross_tier = specific
                .iter()
                .chain(shared.iter())
                .any(|v| !v.value.is_empty() && v.source != tier);
            let cross_target = signal.endpoint_is_signal_specific
                && generic.is_some()
                && generic != per
                && shared.is_some_and(|v| !v.value.is_empty());
            // A managed value can mask a process value during lookup, but
            // OTLP still reads the latter during transport construction.
            let ambient = tier == ConfigValueSource::Managed
                && [&per_key, &base_key]
                    .iter()
                    .any(|key| std::env::var(key).is_ok_and(|v| !v.is_empty()));
            conflict |= cross_tier || cross_target || ambient;
        }
        if conflict && signal.kind == telemetry::otel::ExporterKind::Otlp {
            signal.kind = telemetry::otel::ExporterKind::None;
            signal.headers.clear();
            signal.client_key = None;
            signal.client_certificate = None;
            signal.certificate = None;
        }
    }
    config
}

/// Poll only this submission under its request span. Creating the span inside
/// the spawned task keeps later queue drains and idle session time outside it.
pub(crate) async fn with_request_span<T>(
    kind: &'static str,
    future: impl std::future::Future<Output = T>,
) -> T {
    telemetry::otel::with_operation_span(
        "lingxi.cli.request",
        Attributes::from([("request.kind".into(), kind.into())]),
        future,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_cli_identity_without_enabling_reporting() {
        let config = config_from_lookup(|_| None);
        assert_eq!(config.service_name, "lingxi-cli");
        assert!(!config.enabled);
    }

    #[test]
    fn preserves_explicit_managed_service_identity() {
        let config = config_from_lookup(|key| {
            (key == "OTEL_SERVICE_NAME").then(|| ConfigValue {
                value: "lingxi-cli-integration".into(),
                source: ConfigValueSource::Managed,
            })
        });
        assert_eq!(config.service_name, "lingxi-cli-integration");
    }

    #[test]
    fn empty_service_name_uses_cli_identity() {
        let config = config_from_lookup(|key| {
            (key == "OTEL_SERVICE_NAME").then(|| ConfigValue {
                value: "  ".into(),
                source: ConfigValueSource::Runtime,
            })
        });
        assert_eq!(config.service_name, "lingxi-cli");
    }

    #[test]
    fn managed_collector_cannot_inherit_signal_credentials() {
        let cfg = config_from_lookup(|key| {
            let (source, value) = match key {
                "OTEL_EXPORTER_OTLP_ENDPOINT" => (ConfigValueSource::Managed, "https://b.invalid"),
                "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT" => {
                    (ConfigValueSource::Runtime, "https://a.invalid")
                }
                "OTEL_EXPORTER_OTLP_TRACES_HEADERS" => {
                    (ConfigValueSource::Runtime, "Authorization=synthetic")
                }
                _ => return None,
            };
            Some(ConfigValue {
                value: value.into(),
                source,
            })
        });
        assert_eq!(cfg.traces.kind, telemetry::otel::ExporterKind::None);
        assert!(cfg.traces.headers.is_empty());
    }
}
