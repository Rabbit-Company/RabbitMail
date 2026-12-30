use super::account::{Security, Server};
use super::imap::Credential;
use super::tls;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::Serialize;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;

const READ_TIMEOUT: Duration = Duration::from_secs(60);
const DATA_TIMEOUT: Duration = Duration::from_secs(180);
const CLIENT_NAME: &str = "[127.0.0.1]";

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendResult {
	pub accepted: Vec<String>,
	pub rejected: Vec<String>,
}

#[derive(Debug)]
pub struct Reply {
	pub code: u16,
	pub lines: Vec<String>,
}

impl Reply {
	fn text(&self) -> String {
		self.lines.join(" ")
	}

	fn positive(&self) -> bool {
		(200..400).contains(&self.code)
	}
}

struct Smtp<S> {
	stream: BufReader<S>,
}

impl<S: AsyncRead + AsyncWrite + Unpin> Smtp<S> {
	fn new(stream: S) -> Self {
		Self {
			stream: BufReader::new(stream),
		}
	}

	fn into_inner(self) -> S {
		self.stream.into_inner()
	}

	async fn read(&mut self, limit: Duration) -> Result<Reply, String> {
		tokio::time::timeout(limit, async {
			let mut lines = Vec::new();
			loop {
				let mut line = String::new();
				let read = AsyncReadExt::take(&mut self.stream, 4096)
					.read_line(&mut line)
					.await
					.map_err(|error| format!("The connection to the SMTP server failed: {error}"))?;
				if read == 0 {
					return Err("The SMTP server closed the connection".to_string());
				}
				let line = line.trim_end_matches(['\r', '\n']);
				if line.len() < 3 || !line.as_bytes()[..3].iter().all(u8::is_ascii_digit) {
					return Err("The SMTP server sent an unexpected answer".to_string());
				}
				let code: u16 = line[..3]
					.parse()
					.map_err(|_| "The SMTP server sent an unexpected answer".to_string())?;
				lines.push(line.get(4..).unwrap_or("").to_string());
				if line.as_bytes().get(3) != Some(&b'-') {
					return Ok(Reply { code, lines });
				}
				if lines.len() > 200 {
					return Err("The SMTP server sent too long an answer".to_string());
				}
			}
		})
		.await
		.map_err(|_| "The SMTP server took too long to answer".to_string())?
	}

	async fn write(&mut self, data: &[u8]) -> Result<(), String> {
		let stream = self.stream.get_mut();
		stream
			.write_all(data)
			.await
			.map_err(|error| format!("The connection to the SMTP server failed: {error}"))?;
		stream
			.flush()
			.await
			.map_err(|error| format!("The connection to the SMTP server failed: {error}"))
	}

	async fn command(&mut self, line: &str) -> Result<Reply, String> {
		self.write(format!("{line}\r\n").as_bytes()).await?;
		self.read(READ_TIMEOUT).await
	}

	async fn expect(&mut self, line: &str, code: u16, action: &str) -> Result<Reply, String> {
		let reply = self.command(line).await?;
		if reply.code != code {
			return Err(format!(
				"The SMTP server refused {action}: {} {}",
				reply.code,
				reply.text()
			));
		}
		Ok(reply)
	}
}

fn extensions(reply: &Reply) -> Vec<String> {
	reply
		.lines
		.iter()
		.skip(1)
		.map(|line| line.to_ascii_uppercase())
		.collect()
}

fn offers(extensions: &[String], name: &str) -> bool {
	extensions
		.iter()
		.any(|line| line == name || line.starts_with(&format!("{name} ")))
}

fn auth_mechanisms(extensions: &[String]) -> Vec<String> {
	extensions
		.iter()
		.filter_map(|line| {
			line
				.strip_prefix("AUTH ")
				.or_else(|| line.strip_prefix("AUTH="))
		})
		.flat_map(|rest| rest.split_whitespace().map(str::to_string))
		.collect()
}

fn size_limit(extensions: &[String]) -> Option<usize> {
	extensions
		.iter()
		.find_map(|line| line.strip_prefix("SIZE ")?.trim().parse().ok())
		.filter(|size| *size > 0)
}

pub fn valid_address(address: &str) -> bool {
	address.contains('@')
		&& address.len() <= 320
		&& !address.chars().any(|character| {
			character.is_control() || character.is_whitespace() || matches!(character, '<' | '>')
		})
}

pub fn dot_stuff(raw: &[u8]) -> Vec<u8> {
	let mut output = Vec::with_capacity(raw.len() + raw.len() / 50 + 5);
	let mut line_start = true;
	let mut previous = 0u8;
	for &byte in raw {
		if byte == b'\n' && previous != b'\r' {
			output.push(b'\r');
		}
		if line_start && byte == b'.' {
			output.push(b'.');
		}
		output.push(byte);
		line_start = byte == b'\n';
		previous = byte;
	}
	if !output.ends_with(b"\r\n") {
		output.extend_from_slice(b"\r\n");
	}
	output.extend_from_slice(b".\r\n");
	output
}

async fn authenticate<S: AsyncRead + AsyncWrite + Unpin>(
	smtp: &mut Smtp<S>,
	extensions: &[String],
	username: &str,
	credential: &Credential,
) -> Result<(), String> {
	let mechanisms = auth_mechanisms(extensions);
	let refused = |reply: &Reply| {
		format!(
			"The SMTP server refused the sign-in: {} {}",
			reply.code,
			reply.text()
		)
	};

	match credential {
		Credential::Bearer(token) => {
			let payload = STANDARD.encode(format!("user={username}\x01auth=Bearer {token}\x01\x01"));
			let mut reply = smtp.command(&format!("AUTH XOAUTH2 {payload}")).await?;
			if reply.code == 334 {
				reply = smtp.command("").await?;
			}
			if reply.code != 235 {
				return Err(refused(&reply));
			}
		}
		Credential::Password(password) => {
			if mechanisms.is_empty() || mechanisms.iter().any(|item| item == "PLAIN") {
				let payload = STANDARD.encode(format!("\0{username}\0{password}"));
				let reply = smtp.command(&format!("AUTH PLAIN {payload}")).await?;
				if reply.code != 235 {
					return Err(refused(&reply));
				}
			} else if mechanisms.iter().any(|item| item == "LOGIN") {
				let reply = smtp.command("AUTH LOGIN").await?;
				if reply.code != 334 {
					return Err(refused(&reply));
				}
				let reply = smtp.command(&STANDARD.encode(username)).await?;
				if reply.code != 334 {
					return Err(refused(&reply));
				}
				let reply = smtp.command(&STANDARD.encode(password)).await?;
				if reply.code != 235 {
					return Err(refused(&reply));
				}
			} else {
				return Err("The SMTP server offers no password sign-in the app supports".to_string());
			}
		}
	}
	Ok(())
}

async fn open(server: &Server) -> Result<(Smtp<TlsStream<TcpStream>>, Vec<String>), String> {
	let tcp = tls::tcp(&server.host, server.port).await?;
	let pinned = server.pinned_certificate.as_deref();
	let mut smtp = match server.security {
		Security::Tls => {
			let mut smtp = Smtp::new(tls::upgrade(tcp, &server.host, pinned).await?);
			let greeting = smtp.read(READ_TIMEOUT).await?;
			if greeting.code != 220 {
				return Err(format!("The SMTP server is not ready: {}", greeting.text()));
			}
			smtp
		}
		Security::Starttls => {
			let mut plain = Smtp::new(tcp);
			let greeting = plain.read(READ_TIMEOUT).await?;
			if greeting.code != 220 {
				return Err(format!("The SMTP server is not ready: {}", greeting.text()));
			}
			let hello = plain
				.expect(&format!("EHLO {CLIENT_NAME}"), 250, "the greeting")
				.await?;
			if !offers(&extensions(&hello), "STARTTLS") {
				return Err("The SMTP server does not offer STARTTLS on this port".to_string());
			}
			plain.expect("STARTTLS", 220, "STARTTLS").await?;
			Smtp::new(tls::upgrade(plain.into_inner(), &server.host, pinned).await?)
		}
	};
	let hello = smtp
		.expect(&format!("EHLO {CLIENT_NAME}"), 250, "the greeting")
		.await?;
	Ok((smtp, extensions(&hello)))
}

pub async fn test(server: &Server, credential: &Credential) -> Result<(), String> {
	let (mut smtp, extensions) = open(server).await?;
	authenticate(&mut smtp, &extensions, &server.username, credential).await?;
	let _ = smtp.command("QUIT").await;
	Ok(())
}

pub async fn send(
	server: &Server,
	credential: &Credential,
	from: &str,
	recipients: &[String],
	raw: &[u8],
) -> Result<SendResult, String> {
	if !valid_address(from) {
		return Err("The sender address is invalid".to_string());
	}
	if recipients.is_empty() || recipients.len() > 500 {
		return Err("Add between 1 and 500 recipients".to_string());
	}
	if let Some(bad) = recipients.iter().find(|address| !valid_address(address)) {
		return Err(format!("{bad} is not a valid address"));
	}

	let (mut smtp, extensions) = open(server).await?;
	authenticate(&mut smtp, &extensions, &server.username, credential).await?;

	if let Some(limit) = size_limit(&extensions)
		&& raw.len() > limit
	{
		let _ = smtp.command("QUIT").await;
		return Err(format!(
			"The message is larger than the {} MB the SMTP server accepts",
			limit / 1_000_000
		));
	}

	let eight_bit = raw.iter().any(|byte| *byte >= 0x80);
	let mut mail = format!("MAIL FROM:<{from}>");
	if eight_bit && offers(&extensions, "8BITMIME") {
		mail.push_str(" BODY=8BITMIME");
	}
	if !from.is_ascii() || recipients.iter().any(|address| !address.is_ascii()) {
		if !offers(&extensions, "SMTPUTF8") {
			let _ = smtp.command("QUIT").await;
			return Err("The SMTP server does not accept addresses with non-English letters".to_string());
		}
		mail.push_str(" SMTPUTF8");
	}
	if size_limit(&extensions).is_some() {
		mail.push_str(&format!(" SIZE={}", raw.len()));
	}
	smtp.expect(&mail, 250, "the sender address").await?;

	let mut result = SendResult::default();
	let mut first_refusal = None;
	for recipient in recipients {
		let reply = smtp.command(&format!("RCPT TO:<{recipient}>")).await?;
		if reply.positive() {
			result.accepted.push(recipient.clone());
		} else {
			first_refusal.get_or_insert_with(|| format!("{recipient}: {} {}", reply.code, reply.text()));
			result.rejected.push(recipient.clone());
		}
	}

	if result.accepted.is_empty() {
		let _ = smtp.command("RSET").await;
		let _ = smtp.command("QUIT").await;
		return Err(format!(
			"The SMTP server refused every recipient. {}",
			first_refusal.unwrap_or_default()
		));
	}

	smtp.expect("DATA", 354, "the message").await?;
	smtp.write(&dot_stuff(raw)).await?;
	let reply = smtp.read(DATA_TIMEOUT).await?;
	if reply.code != 250 {
		return Err(format!(
			"The SMTP server refused the message: {} {}",
			reply.code,
			reply.text()
		));
	}
	let _ = smtp.command("QUIT").await;
	Ok(result)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn stuffs_dots_and_normalizes_line_ends() {
		assert_eq!(
			dot_stuff(b"Hi\n.\n..x\r\nend"),
			b"Hi\r\n..\r\n...x\r\nend\r\n.\r\n".to_vec()
		);
		assert_eq!(dot_stuff(b".start\r\n"), b"..start\r\n.\r\n".to_vec());
	}

	#[test]
	fn reads_extensions() {
		let reply = Reply {
			code: 250,
			lines: vec![
				"mail.example.com".into(),
				"SIZE 35882577".into(),
				"AUTH LOGIN PLAIN XOAUTH2".into(),
				"STARTTLS".into(),
				"8BITMIME".into(),
			],
		};
		let found = extensions(&reply);
		assert!(offers(&found, "STARTTLS"));
		assert!(offers(&found, "8BITMIME"));
		assert!(!offers(&found, "SMTPUTF8"));
		assert_eq!(auth_mechanisms(&found), vec!["LOGIN", "PLAIN", "XOAUTH2"]);
		assert_eq!(size_limit(&found), Some(35_882_577));
	}

	#[test]
	fn refuses_addresses_that_break_commands() {
		assert!(valid_address("ana@example.com"));
		assert!(!valid_address("ana@example.com>\r\nRCPT TO:<x@y"));
		assert!(!valid_address("ana example.com"));
	}
}
