use super::http;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use std::time::Duration;
use url::Url;

const MAX_KEY_BYTES: usize = 64 * 1024;
const WKD_ALPHABET: &[u8] = b"ybndrfg8ejkmcpqxot1uwisza345h769";

fn valid_domain(domain: &str) -> bool {
	let labels: Vec<&str> = domain.split('.').collect();
	domain.len() <= 253
		&& labels.len() >= 2
		&& labels.iter().all(|label| {
			(1..=63).contains(&label.len())
				&& !label.starts_with('-')
				&& !label.ends_with('-')
				&& label
					.bytes()
					.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
		})
		&& labels
			.last()
			.is_some_and(|label| label.bytes().any(|byte| byte.is_ascii_lowercase()))
		&& !domain.ends_with(".local")
		&& !domain.ends_with(".localhost")
}

fn valid_hash(hash: &str) -> bool {
	hash.len() == 32 && hash.bytes().all(|byte| WKD_ALPHABET.contains(&byte))
}

fn valid_local(local: &str) -> bool {
	(1..=64).contains(&local.len())
		&& !local
			.chars()
			.any(|character| character.is_whitespace() || character.is_control() || character == '@')
}

fn addresses(domain: &str, hash: &str, local: &str) -> Result<[Url; 2], String> {
	if !valid_domain(domain) || !valid_hash(hash) || !valid_local(local) {
		return Err("The address cannot be looked up".to_string());
	}
	let build = |address: String| {
		let mut url =
			Url::parse(&address).map_err(|_| "The address cannot be looked up".to_string())?;
		url.query_pairs_mut().append_pair("l", local);
		Ok::<Url, String>(url)
	};
	Ok([
		build(format!(
			"https://openpgpkey.{domain}/.well-known/openpgpkey/{domain}/hu/{hash}"
		))?,
		build(format!("https://{domain}/.well-known/openpgpkey/hu/{hash}"))?,
	])
}

async fn fetch(url: &Url) -> Option<Vec<u8>> {
	let headers = [("Accept", "application/octet-stream".to_string())];
	let response = tokio::time::timeout(
		Duration::from_secs(8),
		http::send(http::Request {
			method: "GET",
			url,
			headers: &headers,
			body: &[],
			limit: (MAX_KEY_BYTES + 16 * 1024) as u64,
			pinned: None,
		}),
	)
	.await
	.ok()?
	.ok()?;
	(response.status == 200 && !response.bytes.is_empty() && response.bytes.len() <= MAX_KEY_BYTES)
		.then_some(response.bytes)
}

pub async fn lookup(domain: &str, hash: &str, local: &str) -> Result<Option<String>, String> {
	for url in addresses(domain, hash, local)? {
		if let Some(key) = fetch(&url).await {
			return Ok(Some(STANDARD.encode(key)));
		}
	}
	Ok(None)
}

#[cfg(test)]
mod tests {
	use super::*;

	const HASH: &str = "iy9q119eutrkn8s1mk4r39qejnbu3n5q";

	#[test]
	fn builds_the_advanced_and_the_direct_address() {
		let [advanced, direct] = addresses("example.org", HASH, "Joe.Doe").unwrap();
		assert_eq!(
			advanced.as_str(),
			format!(
				"https://openpgpkey.example.org/.well-known/openpgpkey/example.org/hu/{HASH}?l=Joe.Doe"
			)
		);
		assert_eq!(
			direct.as_str(),
			format!("https://example.org/.well-known/openpgpkey/hu/{HASH}?l=Joe.Doe")
		);
		let [encoded, _] = addresses("example.org", HASH, "a+b&c=d").unwrap();
		assert!(encoded.as_str().ends_with("?l=a%2Bb%26c%3Dd"));
	}

	#[test]
	fn refuses_anything_that_is_not_a_public_mail_domain() {
		for domain in [
			"localhost",
			"printer.local",
			"dev.localhost",
			"192.168.1.10",
			"example.org/evil",
			"example.org:8443",
			"user@example.org",
			"Example.org",
			"-bad.example.org",
			"",
		] {
			assert!(addresses(domain, HASH, "joe").is_err(), "{domain}");
		}
		for hash in [
			"short",
			"IY9Q119EUTRKN8S1MK4R39QEJNBU3N5Q",
			"iy9q119eutrkn8s1mk4r39qejnbu3n5l",
		] {
			assert!(addresses("example.org", hash, "joe").is_err(), "{hash}");
		}
		for local in ["", "has space", "a@b", &"a".repeat(65)] {
			assert!(addresses("example.org", HASH, local).is_err(), "{local}");
		}
	}
}
