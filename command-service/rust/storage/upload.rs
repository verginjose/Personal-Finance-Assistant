use super::{
    backpressure::{bypass_upload_limit, drain_rejected_upload, reject_busy_upload},
    object_store::digest,
    storage,
    validation::{content_type, normalize_profile, normalize_receipt, safe_filename, valid_magic},
};
use crate::{App, Error, Result};
use axum::{
    Json,
    extract::{Multipart, OriginalUri, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

pub(super) async fn upload(
    State(app): State<App>,
    headers: HeaderMap,
    OriginalUri(uri): OriginalUri,
    Query(query): Query<std::collections::HashMap<String, String>>,
    mut multipart: Multipart,
) -> Result<Response> {
    let user_id = super::access::upload_user(&headers, uri.path())?.to_string();
    let s = storage(&app);
    if s.rabbit.is_none() && uri.path().starts_with("/api/bill/") {
        return Err(super::broker::ocr_disabled());
    }
    let permit = if bypass_upload_limit(&headers) {
        None
    } else {
        match s.uploads.clone().try_acquire_owned() {
            Ok(permit) => Some(permit),
            Err(_) => return Ok(reject_busy_upload(multipart).await),
        }
    };
    let profile = uri.path() == "/api/profile/upload";
    let batch = uri.path().starts_with("/api/bill/batch-process/");
    let bill = uri.path().starts_with("/api/bill/");
    let target_currency = query
        .get("targetCurrency")
        .filter(|value| bill && !value.trim().is_empty())
        .map(|value| value.trim().to_ascii_uppercase());
    if target_currency.as_ref().is_some_and(|value| {
        value.len() != 3 || !value.bytes().all(|byte| byte.is_ascii_uppercase())
    }) {
        return Err(Error::bad("Invalid target currency"));
    }
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|_| Error::bad("Malformed multipart upload"))?
    {
        if field.name() != Some("file") {
            continue;
        }
        let mut filename = safe_filename(field.file_name().unwrap_or("upload"));
        let declared = field
            .content_type()
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        // Verify the declared media type against bytes, then normalize the
        // stored extension. Some phone/dataset images have a .jpg name but PNG
        // bytes; downloads must still use the verified type with nosniff.
        let kind = match declared.as_str() {
            "image/png" => "image/png",
            "image/jpeg" => "image/jpeg",
            "image/gif" => "image/gif",
            "image/webp" => "image/webp",
            "application/pdf" => "application/pdf",
            _ => content_type(&filename),
        };
        if kind != content_type(&filename) {
            let extension = match kind {
                "image/png" => "png",
                "image/jpeg" => "jpg",
                "image/gif" => "gif",
                "image/webp" => "webp",
                "application/pdf" => "pdf",
                _ => "bin",
            };
            filename = format!("{filename}.{extension}");
        }
        let csv = kind.starts_with("text/csv");
        let image = kind.starts_with("image/");
        let allowed = (image || (bill && (kind == "application/pdf" || csv)))
            && (declared == kind
                || declared == "application/octet-stream"
                || (csv && ["text/csv", "application/vnd.ms-excel"].contains(&declared.as_str())));
        if !allowed {
            return Err(Error(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "Unsupported file type".into(),
            ));
        }
        let file = tempfile::NamedTempFile::new().map_err(Error::internal)?;
        let mut writer = tokio::fs::File::from_std(file.reopen().map_err(Error::internal)?);
        let mut hasher = Sha256::new();
        let mut head = Vec::new();
        let mut size = 0;
        while let Some(chunk) = field
            .chunk()
            .await
            .map_err(|_| Error::bad("Invalid upload"))?
        {
            size += chunk.len() as u64;
            if size > 12 * 1024 * 1024 {
                return Err(Error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "Upload exceeds 12 MiB".into(),
                ));
            }
            if head.len() < 512 {
                head.extend_from_slice(&chunk[..chunk.len().min(512 - head.len())]);
            }
            hasher.update(&chunk);
            writer.write_all(&chunk).await.map_err(Error::internal)?;
        }
        writer.flush().await.map_err(Error::internal)?;
        if !valid_magic(&head, kind) {
            return Err(Error(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "File contents do not match the declared type".into(),
            ));
        }
        let prefix = if profile {
            String::new()
        } else if batch {
            format!("{}-batch-{}/", user_id, Uuid::new_v4())
        } else {
            format!("{}/", user_id)
        };
        let name = format!("{prefix}{}-{filename}", Uuid::new_v4());
        let bucket = if profile { &s.profiles } else { &s.receipts };
        let inline_ocr = bill && s.ocr_modal_wake_url.is_some();
        let (name, hash, upload_body, bg_bytes, size, inline_payload, _permit) = if image {
            let input = file.reopen().map_err(Error::internal)?;
            let (result, permit) = tokio::task::spawn_blocking(move || {
                let normalized = if profile {
                    normalize_profile(input, kind).map(|bytes| (bytes, "png"))
                } else {
                    normalize_receipt(input, kind)
                };
                (normalized, permit)
            })
            .await
            .map_err(Error::internal)?;
            let (bytes, extension) =
                result.map_err(|_| Error::bad("Invalid or oversized image"))?;
            if bytes.len() > 24 * 1024 * 1024 {
                return Err(Error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "Normalized image exceeds 24 MiB".into(),
                ));
            }
            let size = bytes.len() as u64;
            let name = format!("{prefix}{}.{}", Uuid::new_v4(), extension);
            let hash = digest(&bytes);
            let inline = if inline_ocr {
                let ct = if extension == "png" {
                    "image/png"
                } else {
                    "image/jpeg"
                };
                Some((base64_encode(&bytes), ct))
            } else {
                None
            };
            let (upload_body, bg_bytes) = if inline_ocr {
                (None, Some(bytes))
            } else {
                (Some(reqwest::Body::from(bytes)), None)
            };
            (name, hash, upload_body, bg_bytes, size, inline, permit)
        } else if inline_ocr {
            let raw = tokio::fs::read(file.path())
                .await
                .map_err(Error::internal)?;
            let inline = Some((base64_encode(&raw), kind));
            (
                name,
                hex::encode(hasher.finalize()),
                None,
                Some(raw),
                size,
                inline,
                permit,
            )
        } else {
            let stream = tokio_util::io::ReaderStream::new(
                tokio::fs::File::open(file.path())
                    .await
                    .map_err(Error::internal)?,
            );
            (
                name,
                hex::encode(hasher.finalize()),
                Some(reqwest::Body::wrap_stream(stream)),
                None,
                size,
                None,
                permit,
            )
        };
        let url = format!("/api/storage/{bucket}/{name}");
        if bill && inline_ocr {
            let receipt_id = Uuid::new_v4().to_string();
            let mut event = json!({"userId":user_id,"receiptId":receipt_id,"objectName":name,"bucket":bucket,"isBatch":if batch {"true"} else {"false"}});
            if let Some(c) = target_currency {
                event["targetCurrency"] = json!(c);
            }
            if let Some((b64, ct)) = inline_payload {
                event["fileBase64"] = json!(b64);
                event["contentType"] = json!(ct);
            }
            if let Err(error) = s.publish(event).await {
                if error.0 == StatusCode::TOO_MANY_REQUESTS {
                    drop(field);
                    let mut response =
                        drain_rejected_upload(multipart, error.into_response()).await;
                    response
                        .headers_mut()
                        .insert("retry-after", HeaderValue::from_static("15"));
                    return Ok(response);
                }
                return Err(error);
            }
            s.wake_modal();
            if let Some(bytes) = bg_bytes {
                let app_bg = app.clone();
                let bucket_bg = bucket.to_string();
                let name_bg = name.clone();
                let hash_bg = hash.clone();
                tokio::spawn(async move {
                    let s_bg = storage(&app_bg);
                    match s_bg
                        .request(
                            reqwest::Method::PUT,
                            &bucket_bg,
                            &name_bg,
                            false,
                            &hash_bg,
                            Some((reqwest::Body::from(bytes), size)),
                        )
                        .await
                    {
                        Ok(resp) if resp.status().is_success() => {}
                        Ok(resp) => tracing::warn!(
                            status = %resp.status(),
                            "background receipt archive upload failed"
                        ),
                        Err(err) => tracing::warn!(
                            status = %err.0,
                            "background receipt archive upload errored"
                        ),
                    }
                });
            }
            return Ok((StatusCode::ACCEPTED,Json(json!({"message":if batch {"Batch statement accepted for processing"} else {"Receipt accepted for OCR processing"},"receiptId":receipt_id,"url":url}))).into_response());
        }
        let response = s
            .request(
                reqwest::Method::PUT,
                bucket,
                &name,
                false,
                &hash,
                Some((
                    upload_body.ok_or_else(|| Error::internal("missing upload body"))?,
                    size,
                )),
            )
            .await?;
        if !response.status().is_success() {
            return Err(Error::internal(format!(
                "MinIO upload returned {}",
                response.status()
            )));
        }
        if bill {
            let receipt_id = Uuid::new_v4().to_string();
            let mut event = json!({"userId":user_id,"receiptId":receipt_id,"objectName":name,"bucket":bucket,"isBatch":if batch {"true"} else {"false"}});
            if let Some(c) = target_currency {
                event["targetCurrency"] = json!(c);
            }
            if let Some((b64, ct)) = inline_payload {
                event["fileBase64"] = json!(b64);
                event["contentType"] = json!(ct);
            }
            if let Err(error) = s.publish(event).await {
                if error.0 == StatusCode::TOO_MANY_REQUESTS {
                    // A confirmed broker rejection means the job was not
                    // queued. Remove its object instead of leaking uploads.
                    let cleanup = s
                        .request(
                            reqwest::Method::DELETE,
                            bucket,
                            &name,
                            false,
                            &digest(b""),
                            None,
                        )
                        .await;
                    if !matches!(cleanup, Ok(ref response) if response.status().is_success()) {
                        tracing::warn!("failed to remove a rejected OCR upload");
                    }
                    // Trailing multipart fields may still be in flight. Use
                    // the same bounded drain as the concurrent-upload guard.
                    drop(field);
                    let mut response =
                        drain_rejected_upload(multipart, error.into_response()).await;
                    response
                        .headers_mut()
                        .insert("retry-after", HeaderValue::from_static("15"));
                    return Ok(response);
                }
                return Err(error);
            }
            s.wake_modal();
            return Ok((StatusCode::ACCEPTED,Json(json!({"message":if batch {"Batch statement accepted for processing"} else {"Receipt accepted for OCR processing"},"receiptId":receipt_id,"url":url}))).into_response());
        }
        return Ok(Json(json!({"url":url})).into_response());
    }
    Err(Error::bad("Missing file part"))
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::base64_encode;

    #[test]
    fn base64_encodes_rfc4648_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }
}
