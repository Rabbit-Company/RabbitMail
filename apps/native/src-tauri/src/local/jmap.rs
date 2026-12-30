use super::account::Jmap;
use super::watch::Event;
use super::{http, tls};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::future::Future;
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::Url;

pub(super) const MAIL: &str = "urn:ietf:params:jmap:mail";
const SESSION_LIMIT: u64 = 1024 * 1024;
pub(super) const API_LIMIT: u64 = 32 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
const PING_SECONDS: u64 = 60;
const QUIET_LIMIT: Duration = Duration::from_secs(PING_SECONDS * 2 + 30);
const POLL_INTERVAL: Duration = Duration::from_secs(120);
const MAX_BACKOFF: Duration = Duration::from_secs(15 * 60);
const MAX_EVENT_LINE: usize = 64 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
	method: String,
	url: String,
	#[serde(default)]
	body: String,
	#[serde(default)]
	binary: bool,
	content_type: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Answer {
	status: u16,
	body: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct Session {
	pub url: String,
	pub body: String,
}

pub struct Opened {
	pub session: Session,
	pub origins: Vec<String>,
	pub(super) value: Value,
	pub(super) base: Url,
}

pub fn session_address(input: &str) -> Result<Url, String> {
	let trimmed = input.trim();
	if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(char::is_control) {
		return Err("Enter the address of the JMAP server".to_string());
	}
	let text = if trimmed.contains("://") {
		trimmed.to_string()
	} else {
		format!("https://{trimmed}")
	};
	let mut url = Url::parse(&text).map_err(|_| "The JMAP server address is invalid".to_string())?;
	if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
		return Err("The JMAP server address must start with https://".to_string());
	}
	if url.host_str().is_none() {
		return Err("The JMAP server address is invalid".to_string());
	}
	if url.path().is_empty() || url.path() == "/" {
		url.set_path("/.well-known/jmap");
	}
	url.set_fragment(None);
	Ok(url)
}

fn origin(url: &Url) -> Option<String> {
	Some(format!(
		"{}:{}",
		url.host_str()?.to_ascii_lowercase(),
		url.port_or_known_default()?
	))
}

pub const REFUSED: &str = "The server refused the user name or password";

pub fn token(secret: &str) -> bool {
	!secret.is_empty()
		&& secret.len() <= 4096
		&& secret
			.bytes()
			.all(|byte| byte.is_ascii_alphanumeric() || b"-._~+/=".contains(&byte))
}

pub(super) fn authorization(jmap: &Jmap, password: &str) -> String {
	if jmap.token {
		return format!("Bearer {password}");
	}
	format!(
		"Basic {}",
		STANDARD.encode(format!("{}:{password}", jmap.username))
	)
}

fn origins(session: &Value, base: &Url) -> Result<Vec<String>, String> {
	let mut found = Vec::new();
	for key in ["apiUrl", "downloadUrl", "uploadUrl", "eventSourceUrl"] {
		let Some(value) = session.get(key).and_then(|value| value.as_str()) else {
			if key == "eventSourceUrl" {
				continue;
			}
			return Err("The server sent an incomplete JMAP session".to_string());
		};
		let url = base
			.join(value)
			.map_err(|_| "The server sent an invalid JMAP session".to_string())?;
		if url.scheme() != "https" {
			return Err("The JMAP server uses an address that is not secure".to_string());
		}
		let origin = origin(&url).ok_or("The server sent an invalid JMAP session")?;
		if !found.contains(&origin) {
			found.push(origin);
		}
	}
	Ok(found)
}

pub async fn open(jmap: &Jmap, password: &str) -> Result<Opened, String> {
	let mut url =
		Url::parse(&jmap.url).map_err(|_| "The JMAP server address is invalid".to_string())?;
	let headers = [
		("Accept", "application/json".to_string()),
		("Authorization", authorization(jmap, password)),
	];
	for _ in 0..=MAX_REDIRECTS {
		let response = http::send(http::Request {
			method: "GET",
			url: &url,
			headers: &headers,
			body: &[],
			limit: SESSION_LIMIT,
			pinned: jmap.pinned_certificate.as_deref(),
		})
		.await?;
		match response.status {
			301 | 302 | 303 | 307 | 308 => {
				let location = response
					.header("location")
					.ok_or("The JMAP server sent a redirect without an address")?;
				url = url
					.join(location)
					.map_err(|_| "The JMAP server sent an invalid redirect".to_string())?;
				if url.scheme() != "https" {
					return Err("The JMAP server redirected to an address that is not secure".to_string());
				}
			}
			200 => {
				let session: Value = serde_json::from_slice(&response.bytes)
					.map_err(|_| "This server did not answer with a JMAP session".to_string())?;
				let mail = session
					.get("capabilities")
					.and_then(|capabilities| capabilities.get(MAIL))
					.is_some()
					&& session
						.get("primaryAccounts")
						.and_then(|accounts| accounts.get(MAIL))
						.and_then(|account| account.as_str())
						.is_some();
				if !mail {
					return Err("This server does not offer mail over JMAP".to_string());
				}
				let mut origins = origins(&session, &url)?;
				let own = origin(&url).ok_or("The JMAP server address is invalid")?;
				if !origins.contains(&own) {
					origins.push(own);
				}
				return Ok(Opened {
					session: Session {
						url: url.to_string(),
						body: response.body,
					},
					origins,
					value: session,
					base: url,
				});
			}
			401 | 403 => return Err(REFUSED.to_string()),
			404 => return Err("No JMAP service was found at this address".to_string()),
			status => {
				return Err(format!(
					"The server answered {status} instead of a JMAP session"
				));
			}
		}
	}
	Err("The JMAP server redirected too many times".to_string())
}

fn target(address: &str, allowed: &[String]) -> Result<Url, String> {
	let url = Url::parse(address).map_err(|_| "The address is invalid".to_string())?;
	let known =
		url.scheme() == "https" && origin(&url).is_some_and(|origin| allowed.contains(&origin));
	if !known {
		return Err("This address does not belong to the account's JMAP server".to_string());
	}
	Ok(url)
}

pub async fn request(
	jmap: &Jmap,
	password: &str,
	allowed: &[String],
	request: Request,
	max_body: usize,
) -> Result<Answer, String> {
	let method = match request.method.as_str() {
		"GET" => "GET",
		"POST" => "POST",
		_ => return Err("The request is invalid".to_string()),
	};
	let url = target(&request.url, allowed)?;
	let body = if request.binary {
		if request.body.len() > max_body / 3 * 4 + 4 {
			return Err("The message is too large".to_string());
		}
		STANDARD
			.decode(&request.body)
			.map_err(|_| "The request is invalid".to_string())?
	} else {
		request.body.into_bytes()
	};
	if body.len() > max_body {
		return Err("The message is too large".to_string());
	}
	let mut headers = vec![
		("Accept", "application/json".to_string()),
		("Authorization", authorization(jmap, password)),
	];
	if method == "POST" {
		let kind = request
			.content_type
			.unwrap_or_else(|| "application/json".to_string());
		if kind.is_empty() || kind.len() > 200 || kind.chars().any(char::is_control) {
			return Err("The request is invalid".to_string());
		}
		headers.push(("Content-Type", kind));
	}
	let response = http::send(http::Request {
		method,
		url: &url,
		headers: &headers,
		body: &body,
		limit: API_LIMIT,
		pinned: jmap.pinned_certificate.as_deref(),
	})
	.await?;
	Ok(Answer {
		status: response.status,
		body: response.body,
	})
}

pub async fn download(
	jmap: &Jmap,
	password: &str,
	allowed: &[String],
	address: &str,
	limit: u64,
) -> Result<Vec<u8>, String> {
	let url = target(address, allowed)?;
	let headers = [
		("Accept", "*/*".to_string()),
		("Authorization", authorization(jmap, password)),
	];
	let response = http::send(http::Request {
		method: "GET",
		url: &url,
		headers: &headers,
		body: &[],
		limit,
		pinned: jmap.pinned_certificate.as_deref(),
	})
	.await?;
	match response.status {
		200 => Ok(response.bytes),
		401 | 403 => Err(REFUSED.to_string()),
		404 => Err("The message is no longer on the server".to_string()),
		status => Err(format!("The server answered {status}")),
	}
}

#[derive(Default)]
struct Chunks {
	remaining: usize,
	size: Vec<u8>,
	trailer: bool,
	done: bool,
}

impl Chunks {
	fn feed(&mut self, input: &[u8], output: &mut Vec<u8>) -> Result<(), String> {
		let mut rest = input;
		while !rest.is_empty() && !self.done {
			if self.remaining > 0 {
				let take = self.remaining.min(rest.len());
				output.extend_from_slice(&rest[..take]);
				self.remaining -= take;
				rest = &rest[take..];
				self.trailer = self.remaining == 0;
				continue;
			}
			let Some(end) = rest.iter().position(|byte| *byte == b'\n') else {
				self.size.extend_from_slice(rest);
				if self.size.len() > 64 {
					return Err("The server sent a damaged stream".to_string());
				}
				break;
			};
			self.size.extend_from_slice(&rest[..end]);
			rest = &rest[end + 1..];
			let line = String::from_utf8_lossy(&self.size).trim().to_string();
			self.size.clear();
			if self.trailer && line.is_empty() {
				self.trailer = false;
				continue;
			}
			self.trailer = false;
			let digits = line.split(';').next().unwrap_or("").trim();
			let size = usize::from_str_radix(digits, 16)
				.map_err(|_| "The server sent a damaged stream".to_string())?;
			if size == 0 {
				self.done = true;
			}
			self.remaining = size;
		}
		Ok(())
	}
}

#[derive(Default)]
struct Events {
	line: Vec<u8>,
	name: String,
	data: bool,
}

impl Events {
	fn feed(&mut self, input: &[u8]) -> Result<usize, String> {
		let mut states = 0;
		for byte in input {
			if *byte != b'\n' {
				self.line.push(*byte);
				if self.line.len() > MAX_EVENT_LINE {
					return Err("The server sent a damaged stream".to_string());
				}
				continue;
			}
			let line = String::from_utf8_lossy(&self.line)
				.trim_end_matches('\r')
				.to_string();
			self.line.clear();
			if line.is_empty() {
				if self.name == "state" && self.data {
					states += 1;
				}
				self.name.clear();
				self.data = false;
			} else if let Some(name) = line.strip_prefix("event:") {
				self.name = name.trim().to_string();
			} else if line.starts_with("data:") {
				self.data = true;
			}
		}
		Ok(states)
	}
}

enum Ended {
	Listener,
	Unsupported,
}

async fn stream(
	jmap: &Jmap,
	password: &str,
	opened: &Opened,
	channel: &Channel<Event>,
) -> Result<Ended, String> {
	let Some(template) = opened.value.get("eventSourceUrl").and_then(Value::as_str) else {
		return Ok(Ended::Unsupported);
	};
	let filled = template
		.replace("{types}", "*")
		.replace("{closeafter}", "no")
		.replace("{ping}", &PING_SECONDS.to_string());
	let Some(url) = opened
		.base
		.join(&filled)
		.ok()
		.filter(|url| url.scheme() == "https")
	else {
		return Ok(Ended::Unsupported);
	};
	let host = url
		.host_str()
		.ok_or("The address is invalid")?
		.trim_start_matches('[')
		.trim_end_matches(']')
		.to_string();
	let authority = match url.port() {
		Some(port) => format!("{}:{port}", url.host_str().unwrap_or(&host)),
		None => url.host_str().unwrap_or(&host).to_string(),
	};
	let path = match url.query() {
		Some(query) => format!("{}?{query}", url.path()),
		None => url.path().to_string(),
	};
	let tcp = tls::tcp(&host, url.port_or_known_default().unwrap_or(443)).await?;
	let mut connection = tls::upgrade(tcp, &host, jmap.pinned_certificate.as_deref()).await?;
	let head = format!(
		"GET {path} HTTP/1.1\r\nHost: {authority}\r\nUser-Agent: RabbitMail\r\nAccept: text/event-stream\r\nCache-Control: no-store\r\nAuthorization: {}\r\n\r\n",
		authorization(jmap, password)
	);
	connection
		.write_all(head.as_bytes())
		.await
		.map_err(|error| error.to_string())?;

	let mut buffer = vec![0u8; 8192];
	let mut raw = Vec::new();
	let body = loop {
		let read = tokio::time::timeout(Duration::from_secs(30), connection.read(&mut buffer))
			.await
			.map_err(|_| format!("{host} took too long to answer"))?
			.map_err(|error| error.to_string())?;
		if read == 0 {
			return Err(format!("{host} closed the connection"));
		}
		raw.extend_from_slice(&buffer[..read]);
		if let Some(end) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
			break end + 4;
		}
		if raw.len() > 64 * 1024 {
			return Err(format!("{host} sent too much data"));
		}
	};
	let head = String::from_utf8_lossy(&raw[..body]).to_ascii_lowercase();
	let status = head
		.split_whitespace()
		.nth(1)
		.and_then(|code| code.parse::<u16>().ok())
		.unwrap_or(0);
	if status == 401 || status == 403 {
		return Err(REFUSED.to_string());
	}
	if status != 200 || !head.contains("text/event-stream") {
		return Ok(Ended::Unsupported);
	}
	let mut chunks = head
		.lines()
		.any(|line| line.starts_with("transfer-encoding:") && line.contains("chunked"))
		.then(Chunks::default);
	let mut events = Events::default();
	if channel.send(Event::Online { idle: true }).is_err() {
		return Ok(Ended::Listener);
	}
	let mut pending = raw[body..].to_vec();
	loop {
		if !pending.is_empty() {
			let mut plain = Vec::new();
			match chunks.as_mut() {
				Some(chunks) => chunks.feed(&pending, &mut plain)?,
				None => plain.extend_from_slice(&pending),
			}
			for _ in 0..events.feed(&plain)?.min(1) {
				if channel.send(Event::Changed).is_err() {
					return Ok(Ended::Listener);
				}
			}
			if chunks.as_ref().is_some_and(|chunks| chunks.done) {
				return Err(format!("{host} closed the connection"));
			}
		}
		let read = tokio::time::timeout(QUIET_LIMIT, connection.read(&mut buffer))
			.await
			.map_err(|_| format!("{host} stopped sending updates"))?
			.map_err(|error| error.to_string())?;
		if read == 0 {
			return Err(format!("{host} closed the connection"));
		}
		pending = buffer[..read].to_vec();
	}
}

async fn session<F, Fut>(connect: &F, channel: &Channel<Event>) -> Result<(), String>
where
	F: Fn() -> Fut,
	Fut: Future<Output = Result<(Jmap, String), String>>,
{
	let (jmap, password) = connect().await?;
	let opened = open(&jmap, &password).await?;
	match stream(&jmap, &password, &opened, channel).await? {
		Ended::Listener => Ok(()),
		Ended::Unsupported => {
			if channel.send(Event::Online { idle: false }).is_err() {
				return Ok(());
			}
			loop {
				tokio::time::sleep(POLL_INTERVAL).await;
				if channel.send(Event::Changed).is_err() {
					return Ok(());
				}
			}
		}
	}
}

pub async fn watch<F, Fut>(connect: F, channel: Channel<Event>)
where
	F: Fn() -> Fut,
	Fut: Future<Output = Result<(Jmap, String), String>>,
{
	let mut backoff = Duration::from_secs(5);
	loop {
		let started = std::time::Instant::now();
		match session(&connect, &channel).await {
			Ok(()) => return,
			Err(message) => {
				if channel.send(Event::Offline { message }).is_err() {
					return;
				}
			}
		}
		if started.elapsed() > Duration::from_secs(120) {
			backoff = Duration::from_secs(5);
		}
		tokio::time::sleep(backoff).await;
		backoff = (backoff * 2).min(MAX_BACKOFF);
		if channel.send(Event::Changed).is_err() {
			return;
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn builds_the_session_address_from_what_was_typed() {
		assert_eq!(
			session_address("mail.example.com").unwrap().as_str(),
			"https://mail.example.com/.well-known/jmap"
		);
		assert_eq!(
			session_address(" https://mail.example.com:8443/ ")
				.unwrap()
				.as_str(),
			"https://mail.example.com:8443/.well-known/jmap"
		);
		assert_eq!(
			session_address("https://api.example.com/jmap/session")
				.unwrap()
				.as_str(),
			"https://api.example.com/jmap/session"
		);
		assert!(session_address("http://mail.example.com").is_err());
		assert!(session_address("https://user:pw@mail.example.com").is_err());
		assert!(session_address("").is_err());
		assert!(session_address("mail.example.com\r\nX: y").is_err());
	}

	#[test]
	fn signs_in_with_a_password_or_a_token() {
		let mut jmap = Jmap {
			url: "https://mail.example.com/.well-known/jmap".to_string(),
			username: "ana@example.com".to_string(),
			token: false,
			pinned_certificate: None,
		};
		assert_eq!(
			authorization(&jmap, "secret"),
			"Basic YW5hQGV4YW1wbGUuY29tOnNlY3JldA=="
		);
		jmap.token = true;
		assert_eq!(
			authorization(&jmap, "fmu1-abc.DEF_123"),
			"Bearer fmu1-abc.DEF_123"
		);
		assert!(token("fmu1-abc.DEF_123~+/="));
		assert!(!token("two words"));
		assert!(!token("line\r\nbreak"));
		assert!(!token(""));
		assert!(!token(&"a".repeat(4097)));
	}

	#[test]
	fn only_reaches_the_servers_the_session_names() {
		let base = Url::parse("https://mail.example.com/jmap/session").unwrap();
		let session: Value = serde_json::from_str(
			r#"{"apiUrl":"/jmap/api","downloadUrl":"https://files.example.com/{accountId}/{blobId}/{name}?accept={type}","uploadUrl":"https://mail.example.com/jmap/upload/{accountId}/","eventSourceUrl":"https://mail.example.com/jmap/eventsource?types={types}"}"#,
		)
		.unwrap();
		let allowed = origins(&session, &base).unwrap();
		assert_eq!(allowed, ["mail.example.com:443", "files.example.com:443"]);
		assert!(target("https://mail.example.com/jmap/api", &allowed).is_ok());
		assert!(target("https://files.example.com/a/b/c", &allowed).is_ok());
		assert!(target("https://MAIL.example.com:443/jmap/api", &allowed).is_ok());
		assert!(target("https://evil.example.org/jmap/api", &allowed).is_err());
		assert!(target("https://mail.example.com:8443/jmap/api", &allowed).is_err());
		assert!(target("http://mail.example.com/jmap/api", &allowed).is_err());
		assert!(target("https://mail.example.com.evil.example.org/", &allowed).is_err());
		let insecure: Value = serde_json::from_str(
			r#"{"apiUrl":"http://mail.example.com/jmap/api","downloadUrl":"/d","uploadUrl":"/u"}"#,
		)
		.unwrap();
		assert!(origins(&insecure, &base).is_err());
		let partial: Value = serde_json::from_str(r#"{"apiUrl":"/jmap/api"}"#).unwrap();
		assert!(origins(&partial, &base).is_err());
	}

	#[test]
	fn reads_a_chunked_event_stream_in_pieces() {
		let wire = b"1c\r\nevent: ping\ndata: {\"i\":30}\n\n\r\n2b\r\nevent: state\ndata: {\"changed\":{\"a\":{}}}\n\n\r\n8\r\n: note\n\n\r\n";
		for step in [1usize, 3, 7, wire.len()] {
			let mut chunks = Chunks::default();
			let mut events = Events::default();
			let mut states = 0;
			for piece in wire.chunks(step) {
				let mut plain = Vec::new();
				chunks.feed(piece, &mut plain).unwrap();
				states += events.feed(&plain).unwrap();
			}
			assert_eq!(states, 1, "step {step}");
			assert!(!chunks.done);
		}
		let mut chunks = Chunks::default();
		let mut plain = Vec::new();
		chunks.feed(b"0\r\n\r\n", &mut plain).unwrap();
		assert!(chunks.done);
		assert!(Chunks::default().feed(b"zz\r\n", &mut plain).is_err());
		let mut events = Events::default();
		assert_eq!(
			events
				.feed(b"event: state\r\ndata: {}\r\n\r\nevent: state\n\nevent: other\ndata: 1\n\n")
				.unwrap(),
			1
		);
	}
}
