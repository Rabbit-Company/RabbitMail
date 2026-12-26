use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
pub const UNTRUSTED_PREFIX: &str = "untrusted-certificate:";

pub fn fingerprint(certificate: &[u8]) -> String {
	Sha256::digest(certificate)
		.iter()
		.map(|byte| format!("{byte:02x}"))
		.collect()
}

pub fn valid_fingerprint(value: &str) -> bool {
	value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[derive(Debug)]
struct Verifier {
	inner: Arc<WebPkiServerVerifier>,
	pinned: Option<String>,
	seen: Arc<Mutex<Option<String>>>,
}

impl ServerCertVerifier for Verifier {
	fn verify_server_cert(
		&self,
		end_entity: &CertificateDer<'_>,
		intermediates: &[CertificateDer<'_>],
		server_name: &ServerName<'_>,
		ocsp_response: &[u8],
		now: UnixTime,
	) -> Result<ServerCertVerified, rustls::Error> {
		let seen = fingerprint(end_entity.as_ref());
		if let Ok(mut slot) = self.seen.lock() {
			*slot = Some(seen.clone());
		}

		match self
			.inner
			.verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now)
		{
			Ok(verified) => Ok(verified),
			Err(error) => match &self.pinned {
				Some(pinned) if pinned.eq_ignore_ascii_case(&seen) => Ok(ServerCertVerified::assertion()),
				_ => Err(error),
			},
		}
	}

	fn verify_tls12_signature(
		&self,
		message: &[u8],
		cert: &CertificateDer<'_>,
		dss: &DigitallySignedStruct,
	) -> Result<HandshakeSignatureValid, rustls::Error> {
		self.inner.verify_tls12_signature(message, cert, dss)
	}

	fn verify_tls13_signature(
		&self,
		message: &[u8],
		cert: &CertificateDer<'_>,
		dss: &DigitallySignedStruct,
	) -> Result<HandshakeSignatureValid, rustls::Error> {
		self.inner.verify_tls13_signature(message, cert, dss)
	}

	fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
		self.inner.supported_verify_schemes()
	}
}

fn provider() -> Arc<CryptoProvider> {
	Arc::new(rustls::crypto::aws_lc_rs::default_provider())
}

fn config(
	pinned: Option<&str>,
	seen: Arc<Mutex<Option<String>>>,
) -> Result<Arc<ClientConfig>, String> {
	let provider = provider();
	let roots = Arc::new(RootCertStore {
		roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
	});
	let inner = WebPkiServerVerifier::builder_with_provider(roots, provider.clone())
		.build()
		.map_err(|error| error.to_string())?;
	let verifier = Verifier {
		inner,
		pinned: pinned
			.filter(|value| valid_fingerprint(value))
			.map(str::to_lowercase),
		seen,
	};
	let config = ClientConfig::builder_with_provider(provider)
		.with_safe_default_protocol_versions()
		.map_err(|error| error.to_string())?
		.dangerous()
		.with_custom_certificate_verifier(Arc::new(verifier))
		.with_no_client_auth();
	Ok(Arc::new(config))
}

pub async fn tcp(host: &str, port: u16) -> Result<TcpStream, String> {
	let stream = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((host, port)))
		.await
		.map_err(|_| format!("{host} did not answer on port {port}"))?
		.map_err(|error| format!("{host} could not be reached on port {port}: {error}"))?;
	let _ = stream.set_nodelay(true);
	Ok(stream)
}

pub async fn upgrade(
	stream: TcpStream,
	host: &str,
	pinned: Option<&str>,
) -> Result<TlsStream<TcpStream>, String> {
	let seen = Arc::new(Mutex::new(None));
	let connector = TlsConnector::from(config(pinned, seen.clone())?);
	let name = ServerName::try_from(host.to_string())
		.map_err(|_| format!("{host} is not a valid server name"))?;

	match tokio::time::timeout(CONNECT_TIMEOUT, connector.connect(name, stream)).await {
		Err(_) => Err(format!("{host} did not finish the TLS handshake")),
		Ok(Ok(stream)) => Ok(stream),
		Ok(Err(error)) => {
			let untrusted = error
				.get_ref()
				.and_then(|inner| inner.downcast_ref::<rustls::Error>())
				.is_some_and(|inner| matches!(inner, rustls::Error::InvalidCertificate(_)));
			let fingerprint = seen.lock().ok().and_then(|slot| slot.clone());
			match (untrusted, fingerprint) {
				(true, Some(fingerprint)) => Err(format!("{UNTRUSTED_PREFIX}{fingerprint}")),
				_ => Err(format!("The secure connection to {host} failed: {error}")),
			}
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn fingerprints_are_sha256_hex() {
		let value = fingerprint(b"certificate");
		assert!(valid_fingerprint(&value));
		assert!(!valid_fingerprint("abc"));
		assert!(!valid_fingerprint(&"z".repeat(64)));
	}
}
