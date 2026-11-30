use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use subtle::ConstantTimeEq;

/// Check a `sha256=<hex>` signature of `body` made with `secret`, in constant time.
pub fn verify(secret: &[u8], body: &[u8], header: &str) -> bool {
    let Some(hex_digest) = header.strip_prefix("sha256=") else {
        return false;
    };
    let Ok(given) = hex::decode(hex_digest) else {
        return false;
    };
    given.ct_eq(&digest(secret, body)).into()
}

pub fn sign(secret: &[u8], body: &[u8]) -> String {
    format!("sha256={}", hex::encode(digest(secret, body)))
}

fn digest(secret: &[u8], body: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("HMAC accepts any key length");
    mac.update(body);
    mac.finalize().into_bytes().to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Example from GitHub's "Validating webhook deliveries".
    const SECRET: &[u8] = b"It's a Secret to Everybody";
    const BODY: &[u8] = b"Hello, World!";
    const HEADER: &str = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

    #[test]
    fn accepts_github_example() {
        assert!(verify(SECRET, BODY, HEADER));
        assert_eq!(sign(SECRET, BODY), HEADER);
    }

    #[test]
    fn rejects_other_secret_body_and_format() {
        assert!(!verify(b"other", BODY, HEADER));
        assert!(!verify(SECRET, b"Hello, World?", HEADER));
        assert!(!verify(SECRET, BODY, HEADER.trim_start_matches("sha256=")));
        assert!(!verify(SECRET, BODY, "sha256=zz"));
    }
}
