use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use client::protocol::message::MessageDto;
use lingxi_core::types::utf16_json::{JsonValueView, Utf16JsonProjection};
use lingxi_core::types::{ContentBlock, ConversationMessage, ImageSource};
use serde::{Deserialize, Serialize};
use std::io::Cursor;

const PREFIX: &str = "lingxi-history-image:";
const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
pub(super) const MAX_IMAGE_OUTPUT: usize = 28 * 1024 * 1024;
const THUMBNAIL_EDGE: u32 = 320;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum ImageSize {
    Thumbnail,
    Original,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ImageRequest {
    reference: String,
    size: ImageSize,
    #[serde(default)]
    additional: Vec<ImageVariant>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct ImageVariant {
    reference: String,
    size: ImageSize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ImagePayload {
    media_type: String,
    base64: String,
}

fn image_ref(message: uuid::Uuid, index: usize, media_type: &str) -> Option<String> {
    let suffix = match media_type {
        "image/png" => "png",
        "image/jpeg" => "jpeg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        _ => return None,
    };
    Some(format!("{PREFIX}{message}:{index}:{suffix}"))
}

struct ImageReference {
    message: uuid::Uuid,
    index: usize,
    media_type: &'static str,
    location: Option<(u64, String)>,
}

fn parse_ref(reference: &str) -> Option<ImageReference> {
    let mut parts = reference.strip_prefix(PREFIX)?.split(':');
    let message = uuid::Uuid::parse_str(parts.next()?).ok()?;
    let index = parts.next()?.parse::<usize>().ok()?;
    let media_type = match parts.next()? {
        "png" => "image/png",
        "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    };
    let location = match (parts.next(), parts.next()) {
        (None, None) => None,
        (Some(offset), Some(identity)) if identity.len() <= 172 => Some((
            offset.parse().ok()?,
            String::from_utf8(URL_SAFE_NO_PAD.decode(identity).ok()?).ok()?,
        )),
        _ => return None,
    };
    (parts.next().is_none() && index < 32).then_some(ImageReference {
        message,
        index,
        media_type,
        location,
    })
}

/// Convert the cold capture's private display copy before the lowerer builds
/// image URLs. The engine's separate model history retains the original data.
pub(crate) fn reference_captured_images(row: &mut ConversationMessage) {
    let ConversationMessage::User { id, content, .. } = row else {
        return;
    };
    let images = content.iter_mut().filter_map(|block| match block {
        ContentBlock::Image { source } => Some(source),
        _ => None,
    });
    for (index, source) in images.enumerate() {
        if let ImageSource::Base64 { media_type, .. } = source {
            if let Some(url) = image_ref(id.as_uuid(), index, media_type) {
                *source = ImageSource::Url { url };
            }
        }
    }
}

/// The image reference belongs to the durable message, so it is unchanged by
/// repartitioning or compacting its transcript page.
pub(crate) fn reference_images(message: &mut MessageDto) {
    let id = message
        .transcript_uuid
        .as_deref()
        .and_then(|id| uuid::Uuid::parse_str(id).ok());
    for (index, image) in message.images.iter_mut().enumerate() {
        if let Some(reference) = parse_ref(&image.url) {
            image.media_type = reference.media_type.into();
        } else if image.url.starts_with("data:") {
            if let Some(reference) = id.and_then(|id| image_ref(id, index, &image.media_type)) {
                image.url = reference;
            }
        }
    }
}

/// Replace embedded binary strings before retaining a page of routed rows.
/// Exact UTF-16 transcript text stays in the native projection.
pub(super) fn project_images(
    row: &mut session::jsonl::JsonlMessage,
    location: Option<(u64, &str)>,
) -> Result<bool, String> {
    let Some(id) = uuid::Uuid::parse_str(&row.uuid).ok() else {
        return Ok(false);
    };
    if row.message_type != "user" {
        return Ok(false);
    }
    let mut changed = false;
    let replacements: Vec<_> = image_sources(&row.message)
        .enumerate()
        .filter_map(|(index, (pointer, source))| {
            if source.get_property("type")?.as_str()? != "base64" {
                return None;
            }
            let reference = image_ref(id, index, source.get_property("media_type")?.as_str()?)?;
            let reference = match location {
                Some((offset, identity)) => {
                    format!("{reference}:{offset}:{}", URL_SAFE_NO_PAD.encode(identity))
                }
                None => reference,
            };
            Some((pointer, reference))
        })
        .collect();
    for (pointer, reference) in replacements {
        let projected = Utf16JsonProjection::from_serde_value(&serde_json::json!({
            "type": "url",
            "url": reference,
        }))
        .map_err(|error| error.to_string())?;
        row.message
            .replace_pointer_projection(&pointer, projected)
            .map_err(|error| error.to_string())?;
        changed = true;
    }
    Ok(changed)
}

/// Resolve the offsets of the selected image rows directly against the admitted
/// bytes. The small envelope parser borrows UUIDs and skips the image strings.
pub(crate) fn project_captured_images(
    rows: &mut [session::jsonl::JsonlMessage],
    source: Option<(&str, &str)>,
) {
    use std::collections::{HashMap, HashSet};

    #[derive(Deserialize)]
    struct ImageRow<'a> {
        #[serde(rename = "type")]
        kind: &'a str,
        uuid: &'a str,
        #[serde(rename = "sessionId")]
        owner: &'a str,
        #[serde(rename = "isSidechain", default)]
        sidechain: bool,
    }

    let mut locations = HashMap::new();
    if let Some((content, identity)) = source {
        let mut needed = rows
            .iter()
            .filter(|row| {
                row.message_type == "user"
                    && image_sources(&row.message).any(|(_, image)| {
                        image.get_property("type").and_then(|kind| kind.as_str()) == Some("base64")
                    })
            })
            .map(|row| (row.uuid.as_str(), row.session_id.as_str()))
            .collect::<HashSet<_>>();
        let mut end = content.len();
        for line in content.rsplit('\n') {
            if needed.is_empty() {
                break;
            }
            let offset = end - line.len();
            end = offset.saturating_sub(1);
            if let Ok(row) = serde_json::from_str::<ImageRow<'_>>(line) {
                if row.kind == "user" && !row.sidechain && needed.remove(&(row.uuid, row.owner)) {
                    locations.insert((row.uuid, row.owner), (offset as u64, identity));
                }
            }
        }
    }
    for row in rows {
        let location = locations
            .get(&(row.uuid.as_str(), row.session_id.as_str()))
            .copied();
        // A legacy row whose projection cannot be rewritten is handled by the
        // normal lowering path, which also converts inline images to references.
        let _ = project_images(row, location);
    }
}

fn image_sources(
    message: &Utf16JsonProjection,
) -> impl Iterator<Item = (String, JsonValueView<'_>)> + '_ {
    (0..message.array_len("/content").unwrap_or_default()).filter_map(|index| {
        let prefix = format!("/content/{index}");
        if message.string_at(&format!("{prefix}/type")) != Some("image") {
            return None;
        }
        let pointer = format!("{prefix}/source");
        let source = message.at_pointer(&pointer)?;
        Some((pointer, source))
    })
}

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum ImageResponse {
    Single(ImagePayload),
    Batch(Vec<ImagePayload>),
}

pub(super) fn read(
    source: super::history_page::LatestSource,
    request: ImageRequest,
) -> Result<ImageResponse, String> {
    let first = parse_ref(&request.reference).ok_or("Invalid history image reference")?;
    if request.additional.len() > 7 {
        return Err("Too many history images".into());
    }
    let mut variants = vec![(first.index, first.media_type, request.size)];
    for variant in request.additional {
        let other = parse_ref(&variant.reference).ok_or("Invalid history image reference")?;
        if first.location.is_none()
            || first.message != other.message
            || first.location != other.location
        {
            return Err("Mismatched history image row".into());
        }
        variants.push((other.index, other.media_type, variant.size));
    }
    let row = source.read_message(first.message, first.location)?;
    let mut images = Vec::with_capacity(variants.len());
    let mut remaining = MAX_IMAGE_OUTPUT - 4096;
    for (index, media_type, size) in variants {
        let image = render(&row.message, index, media_type, size)?;
        remaining = remaining
            .checked_sub(image.base64.len())
            .ok_or("History image batch exceeds output limit")?;
        images.push(image);
    }
    if images.len() == 1 {
        Ok(ImageResponse::Single(images.pop().unwrap()))
    } else {
        Ok(ImageResponse::Batch(images))
    }
}

fn render(
    message: &Utf16JsonProjection,
    index: usize,
    media_type: &str,
    size: ImageSize,
) -> Result<ImagePayload, String> {
    let (_, image) = image_sources(message)
        .nth(index)
        .ok_or("History image is unavailable")?;
    if image.get_property("type").and_then(|value| value.as_str()) != Some("base64")
        || image
            .get_property("media_type")
            .and_then(|value| value.as_str())
            != Some(media_type)
    {
        return Err("History image has changed".into());
    }
    let data = image
        .get_property("data")
        .and_then(|value| value.as_str())
        .filter(|data| !data.is_empty() && data.len() <= MAX_IMAGE_OUTPUT - 4096)
        .ok_or("History image exceeds the attachment size limit")?;
    let bytes = STANDARD.decode(data).map_err(|_| "Invalid history image")?;
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("History image exceeds the attachment size limit".into());
    }
    if matches!(size, ImageSize::Original) {
        return Ok(ImagePayload {
            media_type: media_type.into(),
            base64: data.into(),
        });
    }
    let format =
        image::ImageFormat::from_mime_type(media_type).ok_or("Invalid history image type")?;
    let mut image = image::ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(128 * 1024 * 1024);
    image.limits(limits);
    let thumbnail = image
        .decode()
        .map_err(|_| "Unable to decode history image")?
        .thumbnail(THUMBNAIL_EDGE, THUMBNAIL_EDGE);
    let mut output = Cursor::new(Vec::new());
    thumbnail
        .write_to(&mut output, image::ImageFormat::Png)
        .map_err(|_| "Unable to encode history thumbnail")?;
    Ok(ImagePayload {
        media_type: "image/png".into(),
        base64: STANDARD.encode(output.into_inner()),
    })
}
