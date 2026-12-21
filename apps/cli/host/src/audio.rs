//! Interactive /audio commands run on the terminal host, outside the model turn.
use audio_provider::AudioProviderHost;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use std::{io::Write, path::Path, process::Stdio};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};

const HELP: &str = "/audio [--profile NAME | --system] [--model ID] status | transcribe FILE | speak TEXT | realtime\nUse /connect to configure a provider, /model to change the current session, then /audio to refresh. A provider receives the recording or text and may charge for it.";
const MAX_BYTES: u64 = 12 * 1024 * 1024;

#[derive(Default)]
struct Selection<'a> {
    profile: Option<&'a str>,
    model: Option<&'a str>,
    system: bool,
}

fn split(value: &str) -> (&str, &str) {
    value
        .trim()
        .split_once(char::is_whitespace)
        .map_or((value.trim(), ""), |(head, rest)| (head, rest.trim_start()))
}

fn parse(mut args: &str) -> Option<(Selection<'_>, &str, &str)> {
    let mut selection = Selection::default();
    loop {
        let (arg, tail) = split(args);
        match arg {
            "--system"
                if !selection.system
                    && selection.profile.is_none()
                    && selection.model.is_none() =>
            {
                selection.system = true;
                args = tail;
            }
            "--model" | "--profile" if !selection.system => {
                let (id, rest) = split(tail);
                if id.is_empty() || id.starts_with("--") {
                    return None;
                }
                let field = if arg == "--profile" {
                    &mut selection.profile
                } else {
                    &mut selection.model
                };
                if field.replace(id).is_some() {
                    return None;
                }
                args = rest;
            }
            "" | "status" if tail.is_empty() => return Some((selection, "status", "")),
            "realtime" if tail.is_empty() => return Some((selection, arg, "")),
            "speak" | "transcribe" if !tail.is_empty() => return Some((selection, arg, tail)),
            _ => return None,
        }
    }
}

fn system_speech() -> Option<&'static str> {
    ["/usr/bin/say", "/usr/bin/espeak-ng", "/usr/bin/espeak"]
        .into_iter()
        .find(|path| Path::new(path).is_file())
}

fn player() -> Option<&'static str> {
    ["/usr/bin/afplay", "/usr/bin/aplay", "/usr/bin/paplay"]
        .into_iter()
        .find(|path| Path::new(path).is_file())
}

async fn play_system(program: &str, text: &str) -> Option<()> {
    let mut child = Command::new(program)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut input = child.stdin.take()?;
    input.write_all(text.as_bytes()).await.ok()?;
    drop(input);
    child.wait().await.ok()?.success().then_some(())
}

async fn play_pcm(program: &str, response: &Value) -> Option<()> {
    let pcm = STANDARD.decode(response.get("pcmBase64")?.as_str()?).ok()?;
    let rate = u32::try_from(response.get("sampleRateHz")?.as_u64()?).ok()?;
    if pcm.is_empty()
        || pcm.len() % 2 != 0
        || pcm.len() as u64 > MAX_BYTES
        || !(8000..=768000).contains(&rate)
    {
        return None;
    }
    let size = u32::try_from(pcm.len()).ok()?;
    let mut file = tempfile::Builder::new().suffix(".wav").tempfile().ok()?;
    for chunk in [
        b"RIFF".as_slice(),
        &(size + 36).to_le_bytes(),
        b"WAVEfmt ",
        &16_u32.to_le_bytes(),
        &1_u16.to_le_bytes(),
        &1_u16.to_le_bytes(),
        &rate.to_le_bytes(),
        &(rate * 2).to_le_bytes(),
        &2_u16.to_le_bytes(),
        &16_u16.to_le_bytes(),
        b"data",
        &size.to_le_bytes(),
        &pcm,
    ] {
        file.write_all(chunk).ok()?;
    }
    Command::new(program)
        .arg(file.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .status()
        .await
        .ok()?
        .success()
        .then_some(())
}

async fn recording(path: &Path) -> Option<(Vec<u8>, &'static str)> {
    let mime = match path.extension()?.to_str()?.to_lowercase().as_str() {
        "mp3" => "audio/mpeg",
        "m4a" => "audio/m4a",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "webm" => "audio/webm",
        _ => return None,
    };
    let metadata = tokio::fs::metadata(path).await.ok()?;
    if !metadata.is_file() || !(1..=MAX_BYTES).contains(&metadata.len()) {
        return None;
    }
    let mut bytes = Vec::new();
    tokio::fs::File::open(path)
        .await
        .ok()?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .await
        .ok()?;
    (1..=MAX_BYTES)
        .contains(&(bytes.len() as u64))
        .then_some((bytes, mime))
}

fn ready(capability: &Value) -> bool {
    capability["supported"] == true && capability["readiness"] == "ready"
}

pub(crate) async fn run(
    args: &str,
    host: &AudioProviderHost,
    session: Option<(String, String)>,
    cwd: &Path,
) -> String {
    let Some((selection, action, payload)) = parse(args) else {
        return HELP.into();
    };
    let session = session.map(|(session_id, profile_id)| {
        json!({
            "sessionId":session_id, "profileId":profile_id,
            "accountScope":lingxi_core::host::provider_accounts::UNBOUND_ACCOUNT_SCOPE
        })
    });
    let manual = selection.profile.is_some() || selection.model.is_some();
    let mut lines = Vec::new();
    for (kind, command) in [
        ("recognition", "transcribe"),
        ("speech", "speak"),
        ("realtime", "realtime"),
    ] {
        if action != "status" && action != command {
            continue;
        }
        let mut request = json!({
            "operationId":uuid::Uuid::new_v4().to_string(), "kind":kind, "session":session,
            "cloud":{"binding":if selection.profile.is_some() { "explicit_profile" } else { "follow_session" },
                "profileId":selection.profile, "modelId":selection.model}
        });
        let capability: Value = if selection.system
            || (session.is_none() && selection.profile.is_none())
        {
            Value::Null
        } else {
            serde_json::from_str(&host.capabilities(&request.to_string()).await).unwrap_or_default()
        };
        let available = ready(&capability);
        let system = (kind == "speech" && !manual && (!available || player().is_none()))
            .then(system_speech)
            .flatten();
        if action == "status" || kind == "realtime" {
            let destination = if kind == "realtime" {
                "Live microphone streaming requires a connected Desktop or mobile client".to_owned()
            } else if system.is_some() {
                "system".to_owned()
            } else if available && (kind != "speech" || player().is_some()) {
                format!(
                    "{} · {}",
                    capability["profileId"].as_str().unwrap_or_default(),
                    capability["modelId"].as_str().unwrap_or("default")
                )
            } else {
                "unavailable".to_owned()
            };
            lines.push(format!("{command}  {destination}"));
            continue;
        }
        if let Some(program) = system {
            return if play_system(program, payload).await.is_some() {
                "Played with system speech."
            } else {
                "System speech failed."
            }
            .into();
        }
        if !available {
            return format!("No available {kind} service.\n{HELP}");
        }
        request["cloud"]["modelId"] = capability["modelId"].clone();
        let request = request.to_string();
        if kind == "recognition" {
            let Some((bytes, mime)) = recording(&cwd.join(payload)).await else {
                return "Choose a readable WAV, M4A, MP3, FLAC or WebM file up to 12 MiB.".into();
            };
            let value: Value = serde_json::from_str(&host.transcribe(&request, bytes, mime).await)
                .unwrap_or_default();
            return value["text"]
                .as_str()
                .map(|text| {
                    text.chars()
                        .filter(|c| !c.is_control() || *c == '\n')
                        .collect()
                })
                .unwrap_or_else(|| format!("Transcription failed.\n{HELP}"));
        }
        let Some(program) = player() else {
            return "No system audio player is available. Install afplay, aplay or paplay.".into();
        };
        let value: Value =
            serde_json::from_str(&host.synthesize(&request, payload).await).unwrap_or_default();
        return if play_pcm(program, &value).await.is_some() {
            "Played with provider speech.".into()
        } else {
            format!("Speech synthesis or playback failed.\n{HELP}")
        };
    }
    lines.push(HELP.into());
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_audio_override_or_follow_session() {
        let (selection, action, text) =
            parse("--profile meeting --model voice speak hello world").unwrap();
        assert_eq!(selection.profile, Some("meeting"));
        assert_eq!(selection.model, Some("voice"));
        assert_eq!((action, text), ("speak", "hello world"));
        assert!(parse("--system --profile cloud speak hi").is_none());
        assert!(parse("--model tts --system speak hi").is_none());
        assert!(parse("--system speak local").unwrap().0.system);
        assert!(parse("transcribe voice message.wav")
            .unwrap()
            .0
            .profile
            .is_none());
        assert_eq!(parse("").unwrap().1, "status");
        assert!(!ready(
            &json!({"supported":true,"readiness":"needs_configuration"})
        ));
    }
}
