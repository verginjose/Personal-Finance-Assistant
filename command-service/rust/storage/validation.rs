//! Filename sanitization, content types and file signature validation.

pub fn safe_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("upload");
    let safe: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    if safe.is_empty() || safe == "." || safe == ".." {
        "upload".into()
    } else {
        safe
    }
}
pub fn content_type(name: &str) -> &'static str {
    match name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        "csv" => "text/csv; charset=utf-8",
        _ => "application/octet-stream",
    }
}
pub fn valid_magic(head: &[u8], kind: &str) -> bool {
    match kind {
        "image/png" => head.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => head.starts_with(b"\xff\xd8\xff"),
        "image/gif" => head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a"),
        "image/webp" => head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WEBP"),
        "application/pdf" => head.starts_with(b"%PDF"),
        "text/csv; charset=utf-8" => !head.is_empty() && !head.contains(&0),
        _ => false,
    }
}

// Profile photos are shared with other users. Store pixels only, with bounded
// decode dimensions and a small output, regardless of the supplied filename.
pub(super) fn normalize_profile(file: std::fs::File, kind: &str) -> image::ImageResult<Vec<u8>> {
    use image::{ImageFormat, ImageReader, Limits};
    use std::io::{BufReader, Cursor};

    let format = match kind {
        "image/png" => ImageFormat::Png,
        "image/jpeg" => ImageFormat::Jpeg,
        "image/gif" => ImageFormat::Gif,
        "image/webp" => ImageFormat::WebP,
        _ => unreachable!("upload validation accepts only supported image types for profiles"),
    };
    let mut reader = ImageReader::with_format(BufReader::new(file), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode()?;
    let image = if image.width().max(image.height()) > 512 {
        image.thumbnail(512, 512)
    } else {
        image
    };
    let mut output = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image.into_rgba8()).write_to(&mut output, ImageFormat::Png)?;
    Ok(output.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageFormat};
    use std::io::{Cursor, Seek, Write};

    #[test]
    fn profile_requires_a_decodable_image_and_bounds_the_output() {
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(b"\x89PNG\r\n\x1a\n").unwrap();
        file.rewind().unwrap();
        assert!(normalize_profile(file, "image/png").is_err());

        let mut jpeg = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(1024, 512)
            .write_to(&mut jpeg, ImageFormat::Jpeg)
            .unwrap();
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(jpeg.get_ref()).unwrap();
        file.rewind().unwrap();
        let png = normalize_profile(file, "image/jpeg").unwrap();
        let output = image::load_from_memory_with_format(&png, ImageFormat::Png).unwrap();
        assert_eq!((output.width(), output.height()), (512, 256));
    }
}
