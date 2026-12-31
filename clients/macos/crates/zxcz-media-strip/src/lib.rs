#![forbid(unsafe_code)]

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StripError {
    Truncated,
    InvalidFormat(&'static str),
}

impl fmt::Display for StripError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Truncated => write!(f, "image data is truncated"),
            Self::InvalidFormat(reason) => write!(f, "invalid image format: {reason}"),
        }
    }
}

impl std::error::Error for StripError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ImageFormat {
    Jpeg,
    Png,
    Webp,
    Gif,
}

fn detect_magic_format(bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        return Some(ImageFormat::Jpeg);
    }
    if bytes.len() >= 8 && bytes[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some(ImageFormat::Png);
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(ImageFormat::Webp);
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some(ImageFormat::Gif);
    }
    None
}

fn detect_mime_format(mime_type: &str) -> Option<ImageFormat> {
    let base = mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "image/jpeg" | "image/jpg" => Some(ImageFormat::Jpeg),
        "image/png" => Some(ImageFormat::Png),
        "image/webp" => Some(ImageFormat::Webp),
        "image/gif" => Some(ImageFormat::Gif),
        _ => None,
    }
}

/// Strips metadata from JPEG, PNG, WebP, and GIF payloads using strict allowlists.
/// Non-image attachments (e.g. PDF, plain text) pass through unchanged.
pub fn strip_image_metadata(bytes: &[u8], mime_type: &str) -> Result<Vec<u8>, StripError> {
    let format = detect_magic_format(bytes).or_else(|| detect_mime_format(mime_type));
    match format {
        Some(ImageFormat::Jpeg) => strip_jpeg(bytes),
        Some(ImageFormat::Png) => strip_png(bytes),
        Some(ImageFormat::Webp) => strip_webp(bytes),
        Some(ImageFormat::Gif) => strip_gif(bytes),
        None => Ok(bytes.to_vec()),
    }
}

/// Strips JPEG metadata using a strict decoding-segment allowlist and truncates at EOI (`0xFFD9`),
/// eliminating EXIF, GPS, XMP, ICC, IPTC, COM, MPF, and trailing HDRGainMap/motion payloads.
pub fn strip_jpeg(bytes: &[u8]) -> Result<Vec<u8>, StripError> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return Err(StripError::InvalidFormat("missing JPEG SOI"));
    }

    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&[0xFF, 0xD8]);

    let mut pos = 2usize;
    let mut saw_sos = false;

    while pos < bytes.len() {
        if bytes[pos] != 0xFF {
            return Err(StripError::InvalidFormat("expected JPEG marker prefix 0xFF"));
        }
        while pos < bytes.len() && bytes[pos] == 0xFF {
            pos += 1;
        }
        if pos >= bytes.len() {
            return Err(StripError::Truncated);
        }
        let marker = bytes[pos];
        pos += 1;

        if marker == 0xD9 {
            // EOI: stop immediately to drop any appended MPF/HDRGainMap/trailing payloads.
            if !saw_sos {
                return Err(StripError::InvalidFormat("JPEG EOI before SOS"));
            }
            out.extend_from_slice(&[0xFF, 0xD9]);
            return Ok(out);
        }

        if marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            out.extend_from_slice(&[0xFF, marker]);
            continue;
        }

        if pos + 2 > bytes.len() {
            return Err(StripError::Truncated);
        }
        let seg_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        if seg_len < 2 || pos.checked_add(seg_len).is_none_or(|end| end > bytes.len()) {
            return Err(StripError::Truncated);
        }
        let payload = &bytes[pos + 2..pos + seg_len];

        if marker == 0xDA {
            // Start of Scan: copy header + entropy-coded data up to the next non-stuffed/non-RST marker.
            saw_sos = true;
            out.extend_from_slice(&[0xFF, 0xDA]);
            out.extend_from_slice(&bytes[pos..pos + seg_len]);
            pos += seg_len;

            loop {
                if pos >= bytes.len() {
                    return Err(StripError::Truncated);
                }
                let byte = bytes[pos];
                if byte != 0xFF {
                    out.push(byte);
                    pos += 1;
                    continue;
                }
                let ff_start = pos;
                while pos < bytes.len() && bytes[pos] == 0xFF {
                    pos += 1;
                }
                if pos >= bytes.len() {
                    return Err(StripError::Truncated);
                }
                let next = bytes[pos];
                if next == 0x00 || (0xD0..=0xD7).contains(&next) {
                    out.extend_from_slice(&bytes[ff_start..=pos]);
                    pos += 1;
                } else {
                    // Rewind to a single 0xFF so the outer marker loop processes `next`.
                    pos = pos - 1;
                    break;
                }
            }
            continue;
        }

        match marker {
            // SOF0..SOF15 (excluding DHT 0xC4, JPG 0xC8, DAC 0xCC), DHT, DAC, DQT, DRI.
            0xC0..=0xC3
            | 0xC4
            | 0xC5..=0xC7
            | 0xC9..=0xCB
            | 0xCC
            | 0xCD..=0xCF
            | 0xDB
            | 0xDD => {
                out.extend_from_slice(&[0xFF, marker]);
                out.extend_from_slice(&bytes[pos..pos + seg_len]);
            }
            // APP0: keep only minimal 14-byte JFIF header without embedded thumbnail.
            0xE0 if payload.len() >= 14 && &payload[..5] == b"JFIF\0" => {
                out.extend_from_slice(&[0xFF, 0xE0, 0x00, 0x10]);
                out.extend_from_slice(&payload[..12]);
                out.extend_from_slice(&[0x00, 0x00]);
            }
            // APP14: keep only standard 12-byte Adobe color transform header for YCCK/CMYK decoding.
            0xEE if payload.len() == 12 && &payload[..5] == b"Adobe" => {
                out.extend_from_slice(&[0xFF, 0xEE]);
                out.extend_from_slice(&bytes[pos..pos + seg_len]);
            }
            // Drop APP1 (EXIF/GPS/XMP), APP2 (ICC/MPF), APP3..APP13, APP15, COM (0xFE), etc.
            _ => {}
        }

        pos += seg_len;
    }

    Err(StripError::Truncated)
}

/// Strips PNG ancillary metadata chunks using a strict chunk allowlist and truncates at `IEND`.
pub fn strip_png(bytes: &[u8]) -> Result<Vec<u8>, StripError> {
    const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    if bytes.len() < 8 || bytes[..8] != PNG_SIG {
        return Err(StripError::InvalidFormat("missing PNG signature"));
    }

    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&PNG_SIG);

    let mut pos = 8usize;
    let mut saw_ihdr = false;

    while pos < bytes.len() {
        if pos + 12 > bytes.len() {
            return Err(StripError::Truncated);
        }
        let chunk_len = u32::from_be_bytes([
            bytes[pos],
            bytes[pos + 1],
            bytes[pos + 2],
            bytes[pos + 3],
        ]) as usize;
        let chunk_type = &bytes[pos + 4..pos + 8];
        let total_len = chunk_len
            .checked_add(12)
            .ok_or(StripError::Truncated)?;
        let chunk_end = pos.checked_add(total_len).ok_or(StripError::Truncated)?;
        if chunk_end > bytes.len() {
            return Err(StripError::Truncated);
        }

        if !saw_ihdr {
            if chunk_type != b"IHDR" {
                return Err(StripError::InvalidFormat("PNG must begin with IHDR"));
            }
            saw_ihdr = true;
        }

        let allowed = matches!(
            chunk_type,
            b"IHDR"
                | b"PLTE"
                | b"tRNS"
                | b"sRGB"
                | b"IDAT"
                | b"IEND"
                | b"acTL"
                | b"fcTL"
                | b"fdAT"
        );
        if allowed {
            out.extend_from_slice(&bytes[pos..chunk_end]);
        }
        if chunk_type == b"IEND" {
            return Ok(out);
        }

        pos = chunk_end;
    }

    Err(StripError::Truncated)
}

/// Strips EXIF, XMP, ICCP, and unknown chunks from WebP containers, clearing metadata flags in `VP8X`.
pub fn strip_webp(bytes: &[u8]) -> Result<Vec<u8>, StripError> {
    if bytes.len() < 12 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return Err(StripError::InvalidFormat("missing RIFF/WEBP header"));
    }
    let riff_size = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    if riff_size < 4 {
        return Err(StripError::InvalidFormat("invalid WebP RIFF size"));
    }
    let riff_end = 8usize
        .checked_add(riff_size)
        .ok_or(StripError::Truncated)?;
    if riff_end > bytes.len() {
        return Err(StripError::Truncated);
    }

    let mut vp8x_payload: Option<[u8; 10]> = None;
    let mut kept_chunks: Vec<(&[u8], &[u8])> = Vec::new();
    let mut has_image_chunk = false;

    let mut pos = 12usize;
    while pos < riff_end {
        if pos + 8 > riff_end {
            return Err(StripError::Truncated);
        }
        let fourcc = &bytes[pos..pos + 4];
        let chunk_size = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(chunk_size)
            .ok_or(StripError::Truncated)?;
        if data_end > riff_end {
            return Err(StripError::Truncated);
        }
        let padded_end = data_end + (chunk_size % 2);
        if padded_end > riff_end {
            return Err(StripError::Truncated);
        }

        match fourcc {
            b"VP8X" => {
                if chunk_size != 10 {
                    return Err(StripError::InvalidFormat("invalid VP8X chunk length"));
                }
                let mut payload = [0u8; 10];
                payload.copy_from_slice(&bytes[data_start..data_end]);
                // Clear ICCP (0x20), EXIF (0x08), and XMP (0x04) feature flags.
                payload[0] &= !(0x20 | 0x08 | 0x04);
                vp8x_payload = Some(payload);
            }
            b"VP8 " | b"VP8L" | b"ANMF" => {
                has_image_chunk = true;
                kept_chunks.push((fourcc, &bytes[data_start..data_end]));
            }
            b"ALPH" | b"ANIM" => {
                kept_chunks.push((fourcc, &bytes[data_start..data_end]));
            }
            // Drop EXIF, XMP , ICCP, and any unknown chunks.
            _ => {}
        }

        pos = padded_end;
    }

    if !has_image_chunk {
        return Err(StripError::InvalidFormat("WebP missing image bitstream chunk"));
    }

    let mut body = Vec::with_capacity(riff_size);
    body.extend_from_slice(b"WEBP");

    let keep_vp8x = match vp8x_payload {
        Some(payload) => {
            let needs_extended = (payload[0] & (0x10 | 0x02)) != 0 || kept_chunks.len() > 1;
            needs_extended.then_some(payload)
        }
        None => None,
    };

    if let Some(payload) = keep_vp8x {
        body.extend_from_slice(b"VP8X");
        body.extend_from_slice(&(10u32).to_le_bytes());
        body.extend_from_slice(&payload);
    }

    for (fourcc, payload) in kept_chunks {
        let len_u32 =
            u32::try_from(payload.len()).map_err(|_| StripError::InvalidFormat("chunk overflow"))?;
        body.extend_from_slice(fourcc);
        body.extend_from_slice(&len_u32.to_le_bytes());
        body.extend_from_slice(payload);
        if payload.len() % 2 == 1 {
            body.push(0);
        }
    }

    let out_riff_size =
        u32::try_from(body.len()).map_err(|_| StripError::InvalidFormat("RIFF overflow"))?;
    let mut out = Vec::with_capacity(8 + body.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&out_riff_size.to_le_bytes());
    out.extend_from_slice(&body);
    Ok(out)
}

fn skip_gif_sub_blocks(bytes: &[u8], mut pos: usize) -> Result<usize, StripError> {
    loop {
        if pos >= bytes.len() {
            return Err(StripError::Truncated);
        }
        let block_len = bytes[pos] as usize;
        pos += 1;
        if block_len == 0 {
            return Ok(pos);
        }
        pos = pos.checked_add(block_len).ok_or(StripError::Truncated)?;
        if pos > bytes.len() {
            return Err(StripError::Truncated);
        }
    }
}

/// Strips Comment, Plain Text, XMP, ICC, and unknown extensions from GIFs and truncates at `0x3B`.
pub fn strip_gif(bytes: &[u8]) -> Result<Vec<u8>, StripError> {
    if bytes.len() < 13 || (&bytes[..6] != b"GIF87a" && &bytes[..6] != b"GIF89a") {
        return Err(StripError::InvalidFormat("missing GIF header"));
    }

    let mut out = Vec::with_capacity(bytes.len());
    let mut pos = 13usize;
    let lsd_packed = bytes[10];
    if (lsd_packed & 0x80) != 0 {
        let gct_entries = 1usize << ((lsd_packed & 0x07) + 1);
        pos = pos
            .checked_add(gct_entries * 3)
            .ok_or(StripError::Truncated)?;
        if pos > bytes.len() {
            return Err(StripError::Truncated);
        }
    }
    out.extend_from_slice(&bytes[..pos]);

    while pos < bytes.len() {
        let introducer = bytes[pos];
        match introducer {
            0x3B => {
                out.push(0x3B);
                return Ok(out);
            }
            0x2C => {
                let start = pos;
                if pos + 10 > bytes.len() {
                    return Err(StripError::Truncated);
                }
                let packed = bytes[pos + 9];
                pos += 10;
                if (packed & 0x80) != 0 {
                    let lct_entries = 1usize << ((packed & 0x07) + 1);
                    pos = pos
                        .checked_add(lct_entries * 3)
                        .ok_or(StripError::Truncated)?;
                    if pos > bytes.len() {
                        return Err(StripError::Truncated);
                    }
                }
                // LZW minimum code size byte + image data sub-blocks.
                if pos >= bytes.len() {
                    return Err(StripError::Truncated);
                }
                pos += 1;
                pos = skip_gif_sub_blocks(bytes, pos)?;
                out.extend_from_slice(&bytes[start..pos]);
            }
            0x21 => {
                let start = pos;
                if pos + 2 > bytes.len() {
                    return Err(StripError::Truncated);
                }
                let label = bytes[pos + 1];
                let sub_start = pos + 2;
                let end = skip_gif_sub_blocks(bytes, sub_start)?;
                let keep = match label {
                    // Graphic Control Extension (frame delay, disposal, transparency).
                    0xF9 => true,
                    // Application Extension: keep ONLY animation loop count extensions.
                    0xFF => {
                        let block_len = bytes[sub_start] as usize;
                        block_len == 11
                            && sub_start + 12 <= end
                            && (&bytes[sub_start + 1..sub_start + 12] == b"NETSCAPE2.0"
                                || &bytes[sub_start + 1..sub_start + 12] == b"ANIMEXTS1.0")
                    }
                    // Drop Comment (0xFE), Plain Text (0x01), XMP/ICC, and unknown extensions.
                    _ => false,
                };
                if keep {
                    out.extend_from_slice(&bytes[start..end]);
                }
                pos = end;
            }
            _ => return Err(StripError::InvalidFormat("unexpected GIF block introducer")),
        }
    }

    Err(StripError::Truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jpeg_segment(marker: u8, payload: &[u8]) -> Vec<u8> {
        let len = (payload.len() + 2) as u16;
        let mut v = vec![0xFF, marker];
        v.extend_from_slice(&len.to_be_bytes());
        v.extend_from_slice(payload);
        v
    }

    fn png_chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        v.extend_from_slice(kind);
        v.extend_from_slice(payload);
        v.extend_from_slice(&[0xDE, 0xAD, 0xBE, 0xEF]); // dummy CRC for structural tests
        v
    }

    fn webp_chunk(fourcc: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(fourcc);
        v.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        v.extend_from_slice(payload);
        if payload.len() % 2 == 1 {
            v.push(0);
        }
        v
    }

    #[test]
    fn jpeg_strips_exif_xmp_icc_mpf_com_and_truncates_after_eoi() {
        let mut jpg = vec![0xFF, 0xD8];
        // JFIF APP0 with a 2x1 embedded thumbnail (6 bytes).
        let mut jfif = b"JFIF\0\x01\x01\x00\x00\x01\x00\x01\x02\x01".to_vec();
        jfif.extend_from_slice(&[0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF]);
        jpg.extend_from_slice(&jpeg_segment(0xE0, &jfif));
        jpg.extend_from_slice(&jpeg_segment(0xE1, b"Exif\0\0GPS_LAT_37.7749"));
        jpg.extend_from_slice(&jpeg_segment(0xE2, b"ICC_PROFILE\0\x01\x01Display P3"));
        jpg.extend_from_slice(&jpeg_segment(0xE2, b"MPF\0HDRGainMapPointer"));
        jpg.extend_from_slice(&jpeg_segment(0xFE, b"Secret JPEG comment"));
        jpg.extend_from_slice(&jpeg_segment(0xDB, &[0x00, 0x10, 0x20])); // DQT
        jpg.extend_from_slice(&jpeg_segment(0xC0, &[0x08, 0x00, 0x01, 0x00, 0x01, 0x01])); // SOF0
        jpg.extend_from_slice(&jpeg_segment(0xC4, &[0x00, 0x01])); // DHT
        jpg.extend_from_slice(&jpeg_segment(0xDA, &[0x01, 0x01, 0x00, 0x00, 0x3F, 0x00])); // SOS
        // Entropy scan with byte-stuffed 0xFF 0x00 and restart marker 0xFF 0xD0.
        jpg.extend_from_slice(&[0x12, 0xFF, 0x00, 0x34, 0xFF, 0xD0, 0x56]);
        jpg.extend_from_slice(&[0xFF, 0xD9]); // EOI
        // Trailing Apple HDRGainMap / MPF secondary image payload after EOI.
        jpg.extend_from_slice(b"\xFF\xD8SECRET_TRAILING_GAINMAP_GPS\xFF\xD9");

        let stripped = strip_image_metadata(&jpg, "image/jpeg").expect("jpeg strip succeeds");
        let text = String::from_utf8_lossy(&stripped);
        assert!(!text.contains("Exif"));
        assert!(!text.contains("GPS_LAT"));
        assert!(!text.contains("ICC_PROFILE"));
        assert!(!text.contains("Display P3"));
        assert!(!text.contains("HDRGainMap"));
        assert!(!text.contains("Secret JPEG comment"));
        assert!(!text.contains("SECRET_TRAILING"));
        assert!(stripped.starts_with(&[0xFF, 0xD8]));
        assert!(stripped.ends_with(&[0xFF, 0xD9]));
        // Preserves stuffed entropy bytes and restart marker.
        assert!(stripped.windows(7).any(|w| w == [0x12, 0xFF, 0x00, 0x34, 0xFF, 0xD0, 0x56]));
        // JFIF thumbnail dimensions were zeroed and thumbnail bytes removed.
        assert!(stripped.windows(16).any(|w| &w[..14] == b"\xFF\xE0\x00\x10JFIF\0\x01\x01\x00\x00\x01" && &w[14..16] == b"\x00\x01"));
    }

    #[test]
    fn png_keeps_only_whitelisted_chunks_and_truncates_after_iend() {
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        png.extend_from_slice(&png_chunk(b"IHDR", &[0; 13]));
        png.extend_from_slice(&png_chunk(b"sRGB", &[0]));
        png.extend_from_slice(&png_chunk(b"iCCP", b"Display P3\0\0compressed"));
        png.extend_from_slice(&png_chunk(b"eXIf", b"MM\x00*GPS_SECRET"));
        png.extend_from_slice(&png_chunk(b"tEXt", b"Author\0Alice"));
        png.extend_from_slice(&png_chunk(b"iTXt", b"XML:com.adobe.xmp\0\0\0\0\0<xmp/>"));
        png.extend_from_slice(&png_chunk(b"pHYs", &[0, 0, 0x16, 0x25, 0, 0, 0x16, 0x25, 1]));
        png.extend_from_slice(&png_chunk(b"tIME", &[0x07, 0xEA, 12, 30, 10, 5, 0]));
        png.extend_from_slice(&png_chunk(b"tRNS", &[0xFF]));
        png.extend_from_slice(&png_chunk(b"IDAT", &[0x78, 0x9C, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]));
        png.extend_from_slice(&png_chunk(b"IEND", &[]));
        png.extend_from_slice(b"TRAILING_SECRET_BYTES");

        let stripped = strip_image_metadata(&png, "image/png").expect("png strip succeeds");
        let text = String::from_utf8_lossy(&stripped);
        assert!(text.contains("IHDR"));
        assert!(text.contains("sRGB"));
        assert!(text.contains("tRNS"));
        assert!(text.contains("IDAT"));
        assert!(text.contains("IEND"));
        assert!(!text.contains("iCCP"));
        assert!(!text.contains("Display P3"));
        assert!(!text.contains("eXIf"));
        assert!(!text.contains("GPS_SECRET"));
        assert!(!text.contains("Alice"));
        assert!(!text.contains("xmp"));
        assert!(!text.contains("pHYs"));
        assert!(!text.contains("tIME"));
        assert!(!text.contains("TRAILING_SECRET_BYTES"));
    }

    #[test]
    fn webp_strips_exif_xmp_iccp_and_clears_vp8x_metadata_flags() {
        let mut body = b"WEBP".to_vec();
        // VP8X with ICCP(0x20) + ALPH(0x10) + EXIF(0x08) + XMP(0x04) = 0x3C.
        let vp8x = [0x3C, 0, 0, 0, 10, 0, 0, 10, 0, 0];
        body.extend_from_slice(&webp_chunk(b"VP8X", &vp8x));
        body.extend_from_slice(&webp_chunk(b"ICCP", b"Display P3 Profile"));
        body.extend_from_slice(&webp_chunk(b"ALPH", &[0x00, 0xFF]));
        body.extend_from_slice(&webp_chunk(b"VP8 ", &[0x01, 0x02, 0x03]));
        body.extend_from_slice(&webp_chunk(b"EXIF", b"GPS_COORDS_37_122"));
        body.extend_from_slice(&webp_chunk(b"XMP ", b"<x:xmpmeta>secret</x:xmpmeta>"));

        let mut webp = b"RIFF".to_vec();
        webp.extend_from_slice(&(body.len() as u32).to_le_bytes());
        webp.extend_from_slice(&body);
        webp.extend_from_slice(b"TRAILING_GARBAGE");

        let stripped = strip_image_metadata(&webp, "image/webp").expect("webp strip succeeds");
        let text = String::from_utf8_lossy(&stripped);
        assert!(text.contains("VP8X"));
        assert!(text.contains("ALPH"));
        assert!(text.contains("VP8 "));
        assert!(!text.contains("ICCP"));
        assert!(!text.contains("EXIF"));
        assert!(!text.contains("XMP "));
        assert!(!text.contains("TRAILING_GARBAGE"));

        // Verify RIFF size matches actual stripped length - 8.
        let declared = u32::from_le_bytes([stripped[4], stripped[5], stripped[6], stripped[7]]) as usize;
        assert_eq!(declared, stripped.len() - 8);
        // Verify VP8X flags cleared ICCP|EXIF|XMP while preserving ALPH (0x10).
        assert_eq!(stripped[20], 0x10);
    }

    #[test]
    fn gif_strips_comments_and_xmp_while_preserving_animation_loop() {
        let mut gif = b"GIF89a".to_vec();
        // LSD: 1x1, no GCT.
        gif.extend_from_slice(&[1, 0, 1, 0, 0x00, 0, 0]);
        // NETSCAPE2.0 loop extension (must keep).
        gif.extend_from_slice(&[0x21, 0xFF, 11]);
        gif.extend_from_slice(b"NETSCAPE2.0");
        gif.extend_from_slice(&[3, 1, 0, 0, 0]);
        // XMP application extension (must drop).
        gif.extend_from_slice(&[0x21, 0xFF, 11]);
        gif.extend_from_slice(b"XMP DataXMP");
        gif.extend_from_slice(&[6]);
        gif.extend_from_slice(b"secret");
        gif.push(0);
        // Comment extension (must drop).
        gif.extend_from_slice(&[0x21, 0xFE, 11]);
        gif.extend_from_slice(b"private-cmt");
        gif.push(0);
        // Graphic Control Extension (must keep).
        gif.extend_from_slice(&[0x21, 0xF9, 4, 0, 10, 0, 0, 0]);
        // Image Descriptor + minimal LZW data.
        gif.extend_from_slice(&[0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4C, 0x01, 0]);
        // Trailer + trailing bytes.
        gif.push(0x3B);
        gif.extend_from_slice(b"TRAILING_SECRET");

        let stripped = strip_image_metadata(&gif, "image/gif").expect("gif strip succeeds");
        let text = String::from_utf8_lossy(&stripped);
        assert!(text.contains("NETSCAPE2.0"));
        assert!(!text.contains("XMP DataXMP"));
        assert!(!text.contains("private-cmt"));
        assert!(!text.contains("TRAILING_SECRET"));
        assert_eq!(*stripped.last().unwrap(), 0x3B);
    }

    #[test]
    fn non_image_payloads_pass_through_and_corrupt_images_fail_closed() {
        let pdf = b"%PDF-1.7 sample document";
        assert_eq!(
            strip_image_metadata(pdf, "application/pdf").unwrap(),
            pdf.to_vec()
        );
        // Truncated JPEG must fail closed instead of uploading raw bytes.
        assert!(strip_image_metadata(&[0xFF, 0xD8, 0xFF, 0xE1], "image/jpeg").is_err());
        // Mislabeled JPEG bytes uploaded as application/octet-stream are still detected and stripped.
        assert!(strip_image_metadata(&[0xFF, 0xD8, 0xFF, 0xE1], "application/octet-stream").is_err());
    }
}
