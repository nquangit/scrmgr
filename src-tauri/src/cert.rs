//! Installs the CA of an intercepting proxy in the device's user store.
//!
//! Apps ignore user CAs by default. A root module that copies them to the system store at boot
//! makes apps trust them, so this refuses to install on a device without such a module.

use std::{io::Read, time::Duration};

use base64::{prelude::BASE64_STANDARD, Engine};
use md5::{Digest, Md5};

use crate::{
    adb::{parse_address, Adb},
    frida::{as_root, push},
};

/// Of user 0, the only one that every module reads.
const STORE: &str = "/data/misc/user/0/cacerts-added";
const STAGED: &str = "scrcpy-manager-ca.pem";
const MODULES: [&str; 2] = ["trustusercerts", "nccgroup-conscrypt-trustusercerts"];
/// Fills only /system, which is not read when the CAs come from the Conscrypt APEX (Android 14+).
const SYSTEM_ONLY_MODULE: &str = "movecert";
const MAX_CERT: u64 = 1 << 20;
const BEGIN: &str = "-----BEGIN CERTIFICATE-----";
const END: &str = "-----END CERTIFICATE-----";

/// Burp serves its CA at /cert on the proxy port.
pub fn download(address: &str) -> Result<Vec<u8>, String> {
    let address = parse_address(address, Some(8080)).map_err(|_| "Địa chỉ proxy phải có dạng 127.0.0.1:8080")?;
    let agent: ureq::Agent =
        ureq::Agent::config_builder().proxy(None).timeout_global(Some(Duration::from_secs(10))).build().into();
    let mut data = Vec::new();
    agent
        .get(format!("http://{address}/cert"))
        .call()
        .map_err(|e| format!("Không tải được CA từ {address}. Burp đã mở chưa?\n{e}"))?
        .body_mut()
        .as_reader()
        .take(MAX_CERT)
        .read_to_end(&mut data)
        .map_err(|e| format!("Không tải được CA từ {address}: {e}"))?;
    Ok(data)
}

/// Returns `false` if the store already had this certificate. A new one works after a restart.
pub fn install(adb: &Adb, serial: &str, data: &[u8]) -> Result<bool, String> {
    let der = decode(data).ok_or("Đây không phải chứng chỉ PEM hoặc DER")?;
    // Hexadecimal, so safe in the root shell.
    let name = subject_hash(&der).ok_or("Không đọc được tên trong chứng chỉ")?;
    let modules = as_root(
        adb,
        serial,
        "ls -d /apex/com.android.conscrypt/cacerts 2>/dev/null; for d in /data/adb/modules/*; do \
         [ -f $d/module.prop ] && [ ! -e $d/disable ] && [ ! -e $d/remove ] && echo ${d##*/}; done; true",
    )?;
    if !has_module(&modules) {
        return Err("Chưa cài CA: không thấy module nào đưa chứng chỉ người dùng vào hệ thống. \
                    Hãy cài Always Trust User Certificates, khởi động lại máy rồi thử lại."
            .into());
    }
    if is_installed(adb, serial, &name, &der)? {
        return Ok(false);
    }

    // PEM, because the modules copy the file as it is and Flutter cannot read DER.
    push(adb, serial, encode(&der).as_bytes(), STAGED)?;
    let copied = as_root(
        adb,
        serial,
        &format!(
            "n=0; while [ -e {STORE}/{name}.$n ]; do n=$((n + 1)); done; f={STORE}/{name}.$n; \
             mkdir -p {STORE} && cp /data/local/tmp/{STAGED} $f && chown 1000:1000 {STORE} $f && \
             chmod 755 {STORE} && chmod 644 $f && restorecon -R {STORE}"
        ),
    );
    let _ = adb.shell(serial, &format!("rm -f /data/local/tmp/{STAGED}"));
    copied?;
    if !is_installed(adb, serial, &name, &der)? {
        return Err("Đã chép nhưng không thấy CA trong kho chứng chỉ người dùng".into());
    }
    Ok(true)
}

fn is_installed(adb: &Adb, serial: &str, name: &str, der: &[u8]) -> Result<bool, String> {
    let files = as_root(adb, serial, &format!("for f in {STORE}/{name}.*; do base64 -w 0 $f; echo; done"))?;
    Ok(files.lines().any(|line| {
        BASE64_STANDARD.decode(line.trim()).is_ok_and(|file| decode(&file).as_deref() == Some(der))
    }))
}

fn has_module(listing: &str) -> bool {
    let mut lines = listing.lines().map(str::trim);
    let apex = lines.clone().any(|line| line.starts_with("/apex/"));
    lines.any(|line| MODULES.contains(&line) || (line == SYSTEM_ONLY_MODULE && !apex))
}

/// Accepts PEM, with any text around it, or DER. Returns DER.
fn decode(data: &[u8]) -> Option<Vec<u8>> {
    let text = String::from_utf8_lossy(data);
    let der = match text.split_once(BEGIN) {
        Some((_, rest)) => {
            let body: String = rest.split_once(END)?.0.split_whitespace().collect();
            BASE64_STANDARD.decode(body).ok()?
        }
        None => data.to_vec(),
    };
    subject(&der).is_some().then_some(der)
}

fn encode(der: &[u8]) -> String {
    let body = BASE64_STANDARD.encode(der);
    let lines: Vec<_> = body.as_bytes().chunks(64).map(|line| str::from_utf8(line).unwrap()).collect();
    format!("{BEGIN}\n{}\n{END}\n", lines.join("\n"))
}

/// The file name Android looks for, as printed by `openssl x509 -subject_hash_old`.
fn subject_hash(der: &[u8]) -> Option<String> {
    let hash = Md5::digest(subject(der)?);
    Some(format!("{:08x}", u32::from_le_bytes([hash[0], hash[1], hash[2], hash[3]])))
}

/// The encoded subject of an X.509 certificate.
fn subject(der: &[u8]) -> Option<&[u8]> {
    const SEQUENCE: u8 = 0x30;
    const VERSION: u8 = 0xa0;
    let (SEQUENCE, _, certificate, []) = element(der)? else { return None };
    let (SEQUENCE, _, mut fields, _) = element(certificate)? else { return None };
    if let (VERSION, _, _, rest) = element(fields)? {
        fields = rest;
    }
    // Serial number, signature algorithm, issuer, validity.
    for _ in 0..4 {
        fields = element(fields)?.3;
    }
    let (SEQUENCE, subject, _, _) = element(fields)? else { return None };
    Some(subject)
}

/// A tag, the whole element, its content, and what comes after it.
type Element<'a> = (u8, &'a [u8], &'a [u8], &'a [u8]);

/// Splits the first DER element off `data`.
fn element(data: &[u8]) -> Option<Element<'_>> {
    let (&tag, &first) = (data.first()?, data.get(1)?);
    let (header, length) = if first < 0x80 {
        (2, first as usize)
    } else {
        let count = (first & 0x7f) as usize;
        if !(1..=4).contains(&count) {
            return None;
        }
        let bytes = data.get(2..2 + count)?;
        (2 + count, bytes.iter().fold(0, |length, &byte| length << 8 | byte as usize))
    };
    let end = header.checked_add(length)?;
    Some((tag, data.get(..end)?, &data[header..end], &data[end..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    // openssl req -x509 -newkey ec -subj "/C=XX/O=Test/CN=Scrcpy Manager Test CA", key discarded
    const PEM: &str = "-----BEGIN CERTIFICATE-----
MIIBzzCCAXWgAwIBAgIUCXmk3nlQbLdRFwwWP1KazbgypigwCgYIKoZIzj0EAwIw
PTELMAkGA1UEBhMCWFgxDTALBgNVBAoMBFRlc3QxHzAdBgNVBAMMFlNjcmNweSBN
YW5hZ2VyIFRlc3QgQ0EwHhcNMjcwMTAxMDk0MzU2WhcNMjcwMTAzMDk0MzU2WjA9
MQswCQYDVQQGEwJYWDENMAsGA1UECgwEVGVzdDEfMB0GA1UEAwwWU2NyY3B5IE1h
bmFnZXIgVGVzdCBDQTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABN7T8J140sUU
CvJsplspeo5kEbJsSMtSBxFdqaaTaPGkvI3NJ2nPHGQLk16a/RLPMFeUDBJCsVac
xdrSjYcWlEqjUzBRMB0GA1UdDgQWBBTLAbGFf1m4IvkUonutr/TxRM7X7TAfBgNV
HSMEGDAWgBTLAbGFf1m4IvkUonutr/TxRM7X7TAPBgNVHRMBAf8EBTADAQH/MAoG
CCqGSM49BAMCA0gAMEUCIEiizBPkTf/lm7DV+mJ3HAVX3ultIeTMN2u1Ij48rAxo
AiEAxIgaMWnoxeIjJUqU5+vM7CRbDxUrIc9zQIBDoPH4pmE=
-----END CERTIFICATE-----
";

    #[test]
    fn names_the_file_like_openssl() {
        let der = decode(PEM.as_bytes()).unwrap();
        assert_eq!(subject_hash(&der).as_deref(), Some("fc808285"));
    }

    #[test]
    fn reads_pem_and_der() {
        let der = decode(PEM.as_bytes()).unwrap();
        assert_eq!(decode(&der).as_ref(), Some(&der));
        assert_eq!(decode(format!("subject=Test\r\n{}", PEM.replace('\n', "\r\n")).as_bytes()).as_ref(), Some(&der));
        assert_eq!(encode(&der), PEM);
    }

    #[test]
    fn rejects_everything_else() {
        let der = decode(PEM.as_bytes()).unwrap();
        for length in 0..der.len() {
            assert!(decode(&der[..length]).is_none(), "{length}");
        }
        for bad in [&b"<html>Burp</html>"[..], b"0\x84\xff\xff\xff\xff", BEGIN.as_bytes()] {
            assert!(decode(bad).is_none());
        }
    }

    #[test]
    fn needs_a_module_that_reaches_the_store_in_use() {
        assert!(has_module("other\ntrustusercerts\r\n"));
        assert!(has_module("/apex/com.android.conscrypt/cacerts\ntrustusercerts"));
        assert!(has_module("movecert"));
        assert!(!has_module("/apex/com.android.conscrypt/cacerts\nmovecert"));
        assert!(!has_module("") && !has_module("trustusercerts2"));
    }
}
