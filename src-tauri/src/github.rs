//! Downloads files from the releases of a GitHub repository.

use std::{io::Read, time::Duration};

use sha2::{Digest, Sha256};
use ureq::ResponseExt;

pub const MAX_DOWNLOAD: u64 = 200 << 20;

/// The tag of the newest stable release: ".../releases/latest" redirects to ".../releases/tag/TAG".
pub fn latest_tag(releases: &str) -> Result<String, String> {
    let response = get(&format!("{releases}/latest"))?;
    Ok(response.get_uri().path().rsplit('/').next().unwrap_or_default().into())
}

/// Returns the file, and whether GitHub had a SHA-256 to check it against.
pub fn download_asset(releases: &str, tag: &str, asset: &str, progress: impl Fn(u8)) -> Result<(Vec<u8>, bool), String> {
    // The release page, because the GitHub API allows only 60 calls per hour and IP address,
    // which people behind a shared VPN use up quickly.
    let page = download(&format!("{releases}/expanded_assets/{tag}"), |_| {})
        .map_err(|e| format!("Không tìm thấy bản {tag}: {e}"))?;
    let digest = find_digest(&String::from_utf8_lossy(&page), asset)
        .ok_or_else(|| format!("Bản {tag} không có file {asset}"))?;
    let data = download(&format!("{releases}/download/{tag}/{asset}"), progress)?;
    if digest.as_ref().is_some_and(|expected| *expected != sha256(&data)) {
        return Err("File tải về sai SHA-256, đã huỷ".into());
    }
    Ok((data, digest.is_some()))
}

fn get(url: &str) -> Result<ureq::http::Response<ureq::Body>, String> {
    let agent: ureq::Agent =
        ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(600))).build().into();
    agent.get(url).header("User-Agent", "scrcpy-manager").call().map_err(|e| e.to_string())
}

fn download(url: &str, progress: impl Fn(u8)) -> Result<Vec<u8>, String> {
    let mut response = get(url)?;
    let total: Option<u64> = response.headers().get("content-length").and_then(|v| v.to_str().ok()?.parse().ok());
    let mut reader = response.body_mut().with_config().limit(MAX_DOWNLOAD).reader();
    let mut data = Vec::new();
    let mut last = None;
    while reader.by_ref().take(256 << 10).read_to_end(&mut data).map_err(|e| e.to_string())? > 0 {
        let percent = total.filter(|t| *t > 0).map(|t| (data.len() as u64 * 100 / t).min(100) as u8);
        if let Some(percent) = percent.filter(|_| percent != last) {
            progress(percent);
            last = Some(percent);
        }
    }
    Ok(data)
}

/// `None` if the page does not list `asset`, `Some(None)` if it has no digest, as for older releases.
fn find_digest(page: &str, asset: &str) -> Option<Option<String>> {
    let (_, rest) = page.split_once(&format!(">{asset}<"))?;
    let item = rest.split("</li>").next()?;
    let digest = item.split_once("sha256:").and_then(|(_, hex)| hex.get(..64));
    Some(digest.filter(|d| d.bytes().all(|b| b.is_ascii_hexdigit())).map(String::from))
}

pub fn sha256(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_digest_of_the_right_asset() {
        let hex = "ab".repeat(32);
        let page = format!(
            "<li><span>server-arm64.xz</span><span>sha256:{hex}</span></li>\
             <li><span>server-x86.xz</span></li><li><span>other</span>sha256:{}</li>",
            "cd".repeat(32)
        );
        assert_eq!(find_digest(&page, "server-arm64.xz"), Some(Some(hex)));
        assert_eq!(find_digest(&page, "server-x86.xz"), Some(None));
        assert_eq!(find_digest(&page, "server-arm.xz"), None);
    }
}
