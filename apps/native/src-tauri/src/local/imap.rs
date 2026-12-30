use super::account::{Security, Server};
use super::tls;
use super::utf7;
use async_imap::types::{Flag, NameAttribute};
use async_imap::{Authenticator, Client, Session, imap_proto};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use futures_util::{StreamExt, TryStreamExt};
use serde::Serialize;
use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Instant;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;

pub const LOST: &str = "The connection to the mail server was lost";

#[derive(Debug)]
pub struct Checked<S>(S);

impl<S: AsyncRead + Unpin> AsyncRead for Checked<S> {
	fn poll_read(
		self: Pin<&mut Self>,
		context: &mut Context<'_>,
		buffer: &mut ReadBuf<'_>,
	) -> Poll<io::Result<()>> {
		if buffer.remaining() == 0 {
			return Poll::Ready(Ok(()));
		}
		let before = buffer.filled().len();
		match Pin::new(&mut self.get_mut().0).poll_read(context, buffer) {
			Poll::Ready(Ok(())) if buffer.filled().len() == before => {
				Poll::Ready(Err(io::ErrorKind::UnexpectedEof.into()))
			}
			other => other,
		}
	}
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Checked<S> {
	fn poll_write(
		self: Pin<&mut Self>,
		context: &mut Context<'_>,
		bytes: &[u8],
	) -> Poll<io::Result<usize>> {
		Pin::new(&mut self.get_mut().0).poll_write(context, bytes)
	}

	fn poll_flush(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
		Pin::new(&mut self.get_mut().0).poll_flush(context)
	}

	fn poll_shutdown(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
		Pin::new(&mut self.get_mut().0).poll_shutdown(context)
	}
}

pub type Stream = Checked<TlsStream<TcpStream>>;

pub enum Credential {
	Password(String),
	Bearer(String),
}

#[derive(Clone, Copy, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
	pub idle: bool,
	pub r#move: bool,
	pub uidplus: bool,
	pub condstore: bool,
	pub special_use: bool,
}

pub struct Connection {
	pub session: Session<Stream>,
	pub selected: Option<String>,
	pub capabilities: Capabilities,
	pub used: Instant,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
	pub path: String,
	pub name: String,
	pub delimiter: Option<String>,
	pub special: Option<String>,
	pub selectable: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderStatus {
	pub uid_validity: u32,
	pub uid_next: u32,
	pub exists: u32,
	pub highest_modseq: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
	pub uid: u32,
	pub flags: Vec<String>,
	pub size: u32,
	pub internal_date: Option<String>,
	pub header: String,
	pub text: String,
	pub attachments: Vec<AttachmentInfo>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct AttachmentInfo {
	pub name: String,
	pub size: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderCount {
	pub path: String,
	pub messages: u32,
	pub unseen: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagState {
	pub uid: u32,
	pub flags: Vec<String>,
	pub modseq: Option<u64>,
}

struct XOAuth2 {
	user: String,
	token: String,
}

impl Authenticator for XOAuth2 {
	type Response = String;

	fn process(&mut self, _challenge: &[u8]) -> String {
		format!("user={}\x01auth=Bearer {}\x01\x01", self.user, self.token)
	}
}

pub fn describe(error: async_imap::error::Error) -> String {
	use async_imap::error::Error;
	match error {
		Error::No(text) | Error::Bad(text) => {
			let text = text.trim();
			if text.is_empty() {
				"The mail server refused the request".to_string()
			} else {
				format!("The mail server answered: {text}")
			}
		}
		Error::ConnectionLost => LOST.to_string(),
		Error::Io(error) => io_error(error),
		other => format!("The mail server sent an unexpected answer: {other}"),
	}
}

fn sign_in_error(error: async_imap::error::Error) -> String {
	use async_imap::error::Error;
	match error {
		Error::No(text) => {
			let text = text.trim();
			if text.is_empty() {
				"The mail server refused the user name or password".to_string()
			} else {
				format!("The mail server refused the sign-in: {text}")
			}
		}
		other => describe(other),
	}
}

async fn greeting<T>(client: &mut Client<T>) -> Result<(), String>
where
	T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + std::fmt::Debug + Send,
{
	let response = tokio::time::timeout(tls::CONNECT_TIMEOUT, client.read_response())
		.await
		.map_err(|_| "The mail server did not greet the app".to_string())?
		.map_err(|error| format!("The connection to the mail server failed: {error}"))?;
	match response {
		Some(response)
			if !matches!(
				response.parsed(),
				imap_proto::Response::Data {
					status: imap_proto::Status::Bye,
					..
				}
			) =>
		{
			Ok(())
		}
		_ => Err("The mail server closed the connection".to_string()),
	}
}

pub async fn connect(server: &Server, credential: &Credential) -> Result<Connection, String> {
	let tcp = tls::tcp(&server.host, server.port).await?;
	let pinned = server.pinned_certificate.as_deref();
	let stream = match server.security {
		Security::Tls => Checked(tls::upgrade(tcp, &server.host, pinned).await?),
		Security::Starttls => {
			let mut client = Client::new(tcp);
			greeting(&mut client).await?;
			tokio::time::timeout(
				tls::CONNECT_TIMEOUT,
				client.run_command_and_check_ok("STARTTLS", None),
			)
			.await
			.map_err(|_| "The mail server did not answer STARTTLS".to_string())?
			.map_err(|_| "The mail server does not offer STARTTLS on this port".to_string())?;
			Checked(tls::upgrade(client.into_inner(), &server.host, pinned).await?)
		}
	};
	let mut client = Client::new(stream);
	if server.security == Security::Tls {
		greeting(&mut client).await?;
	}

	let sign_in = async {
		match credential {
			Credential::Password(password) => client
				.login(&server.username, password)
				.await
				.map_err(|(error, _)| sign_in_error(error)),
			Credential::Bearer(token) => client
				.authenticate(
					"XOAUTH2",
					XOAuth2 {
						user: server.username.clone(),
						token: token.clone(),
					},
				)
				.await
				.map_err(|(error, _)| sign_in_error(error)),
		}
	};
	let mut session = tokio::time::timeout(tls::CONNECT_TIMEOUT * 2, sign_in)
		.await
		.map_err(|_| "The mail server took too long to sign in".to_string())??;

	let offered = session.capabilities().await.map_err(describe)?;
	let capabilities = Capabilities {
		idle: offered.has_str("IDLE"),
		r#move: offered.has_str("MOVE"),
		uidplus: offered.has_str("UIDPLUS"),
		condstore: offered.has_str("CONDSTORE") || offered.has_str("QRESYNC"),
		special_use: offered.has_str("SPECIAL-USE"),
	};

	Ok(Connection {
		session,
		selected: None,
		capabilities,
		used: Instant::now(),
	})
}

pub fn flag_name(flag: &Flag<'_>) -> String {
	match flag {
		Flag::Seen => "\\Seen".to_string(),
		Flag::Answered => "\\Answered".to_string(),
		Flag::Flagged => "\\Flagged".to_string(),
		Flag::Deleted => "\\Deleted".to_string(),
		Flag::Draft => "\\Draft".to_string(),
		Flag::Recent => "\\Recent".to_string(),
		Flag::MayCreate => "\\*".to_string(),
		Flag::Custom(name) => name.to_string(),
	}
}

pub fn valid_flag(flag: &str) -> bool {
	matches!(
		flag,
		"\\Seen" | "\\Answered" | "\\Flagged" | "\\Deleted" | "\\Draft"
	) || (!flag.is_empty()
		&& flag.len() <= 64
		&& flag.bytes().all(|byte| {
			byte.is_ascii_alphanumeric() || matches!(byte, b'$' | b'_' | b'.' | b'-' | b'&' | b'+' | b',')
		}))
}

pub fn flag_list(flags: &[String]) -> Result<String, String> {
	if let Some(bad) = flags.iter().find(|flag| !valid_flag(flag)) {
		return Err(format!("{bad} is not a valid message flag"));
	}
	Ok(format!("({})", flags.join(" ")))
}

pub fn uid_set(uids: &[u32]) -> Result<String, String> {
	let mut sorted: Vec<u32> = uids.iter().copied().filter(|uid| *uid > 0).collect();
	sorted.sort_unstable();
	sorted.dedup();
	if sorted.is_empty() {
		return Err("No messages were chosen".to_string());
	}
	if sorted.len() > 5000 {
		return Err("Too many messages were chosen at once".to_string());
	}

	let mut parts = Vec::new();
	let mut start = sorted[0];
	let mut end = sorted[0];
	for &uid in &sorted[1..] {
		if uid == end + 1 {
			end = uid;
		} else {
			parts.push(if start == end {
				start.to_string()
			} else {
				format!("{start}:{end}")
			});
			start = uid;
			end = uid;
		}
	}
	parts.push(if start == end {
		start.to_string()
	} else {
		format!("{start}:{end}")
	});
	Ok(parts.join(","))
}

pub fn valid_path(path: &str) -> bool {
	!path.is_empty()
		&& path.len() <= 1000
		&& !path.chars().any(|character| character.is_control())
		&& path.is_ascii()
}

fn special(attributes: &[NameAttribute<'_>]) -> Option<String> {
	attributes
		.iter()
		.find_map(|attribute| match attribute {
			NameAttribute::Sent => Some("sent"),
			NameAttribute::Drafts => Some("drafts"),
			NameAttribute::Junk => Some("junk"),
			NameAttribute::Trash => Some("trash"),
			NameAttribute::Archive => Some("archive"),
			NameAttribute::All => Some("all"),
			NameAttribute::Flagged => Some("flagged"),
			_ => None,
		})
		.map(str::to_string)
}

pub async fn folders(connection: &mut Connection) -> Result<Vec<Folder>, String> {
	let names: Vec<_> = connection
		.session
		.list(Some(""), Some("*"))
		.await
		.map_err(describe)?
		.try_collect()
		.await
		.map_err(describe)?;

	Ok(
		names
			.iter()
			.filter(|name| valid_path(name.name()))
			.map(|name| {
				let attributes = name.attributes();
				let selectable = !attributes.iter().any(|attribute| match attribute {
					NameAttribute::NoSelect => true,
					NameAttribute::Extension(value) => value.eq_ignore_ascii_case("\\NonExistent"),
					_ => false,
				});
				Folder {
					path: name.name().to_string(),
					name: utf7::decode(name.name()),
					delimiter: name.delimiter().map(str::to_string),
					special: special(attributes),
					selectable,
				}
			})
			.collect(),
	)
}

pub async fn select(connection: &mut Connection, path: &str) -> Result<FolderStatus, String> {
	if !valid_path(path) {
		return Err("The folder name is invalid".to_string());
	}
	connection.selected = None;
	let mailbox = if connection.capabilities.condstore {
		connection.session.select_condstore(path).await
	} else {
		connection.session.select(path).await
	}
	.map_err(describe)?;
	connection.selected = Some(path.to_string());
	Ok(FolderStatus {
		uid_validity: mailbox.uid_validity.unwrap_or(0),
		uid_next: mailbox.uid_next.unwrap_or(0),
		exists: mailbox.exists,
		highest_modseq: mailbox.highest_modseq,
	})
}

async fn ensure(connection: &mut Connection, path: &str) -> Result<(), String> {
	if connection.selected.as_deref() != Some(path) {
		select(connection, path).await?;
	}
	Ok(())
}

pub async fn alive(connection: &mut Connection) -> Result<(), String> {
	connection.session.noop().await.map_err(describe)
}

pub async fn counts(
	connection: &mut Connection,
	paths: &[String],
) -> Result<Vec<FolderCount>, String> {
	if paths.len() > 200 {
		return Err("Too many folders were asked for at once".to_string());
	}
	let mut found = Vec::with_capacity(paths.len());
	for path in paths {
		if !valid_path(path) {
			return Err("The folder name is invalid".to_string());
		}
		match connection.session.status(path, "(MESSAGES UNSEEN)").await {
			Ok(status) => found.push(FolderCount {
				path: path.clone(),
				messages: status.exists,
				unseen: status.unseen.unwrap_or(0),
			}),
			Err(async_imap::error::Error::No(_)) => {}
			Err(error) => return Err(describe(error)),
		}
	}
	Ok(found)
}

pub async fn uids(connection: &mut Connection, path: &str) -> Result<Vec<u32>, String> {
	ensure(connection, path).await?;
	let mut found: Vec<u32> = connection
		.session
		.uid_search("ALL")
		.await
		.map_err(describe)?
		.into_iter()
		.collect();
	found.sort_unstable();
	Ok(found)
}

#[cfg(any(target_os = "android", test))]
pub async fn unseen_since(
	connection: &mut Connection,
	path: &str,
	from: u32,
) -> Result<Vec<u32>, String> {
	ensure(connection, path).await?;
	let mut found: Vec<u32> = connection
		.session
		.uid_search(format!("UNSEEN UID {from}:*"))
		.await
		.map_err(describe)?
		.into_iter()
		.filter(|uid| *uid >= from)
		.collect();
	found.sort_unstable();
	Ok(found)
}

pub async fn summaries(
	connection: &mut Connection,
	path: &str,
	uids: &[u32],
	preview: bool,
) -> Result<Vec<Summary>, String> {
	if uids.len() > 500 {
		return Err("Too many messages were asked for at once".to_string());
	}
	let set = uid_set(uids)?;
	ensure(connection, path).await?;
	let fetched: Vec<_> = connection
		.session
		.uid_fetch(
			set,
			if preview {
				"(UID FLAGS RFC822.SIZE INTERNALDATE BODYSTRUCTURE BODY.PEEK[HEADER] BODY.PEEK[TEXT]<0.3072>)"
			} else {
				"(UID FLAGS RFC822.SIZE INTERNALDATE BODY.PEEK[HEADER])"
			},
		)
		.await
		.map_err(describe)?
		.try_collect()
		.await
		.map_err(describe)?;

	Ok(
		fetched
			.iter()
			.filter_map(|fetch| {
				Some(Summary {
					uid: fetch.uid?,
					flags: fetch.flags().map(|flag| flag_name(&flag)).collect(),
					size: fetch.size.unwrap_or(0),
					internal_date: fetch.internal_date().map(|date| date.to_rfc3339()),
					header: STANDARD.encode(fetch.header().unwrap_or_default()),
					text: STANDARD.encode(fetch.text().unwrap_or_default()),
					attachments: fetch.bodystructure().map(attachments).unwrap_or_default(),
				})
			})
			.collect(),
	)
}

fn parameter(params: &imap_proto::BodyParams<'_>, name: &str) -> Option<String> {
	let list = params.as_ref()?;
	if let Some((_, value)) = list.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)) {
		return Some(value.to_string());
	}
	let extended = format!("{name}*");
	let (_, value) = list
		.iter()
		.find(|(key, _)| key.eq_ignore_ascii_case(&extended))?;
	let encoded = value.splitn(3, '\'').nth(2).unwrap_or(value);
	let mut bytes = Vec::with_capacity(encoded.len());
	let mut input = encoded.bytes();
	while let Some(byte) = input.next() {
		if byte == b'%' {
			let high = input.next().and_then(|digit| (digit as char).to_digit(16));
			let low = input.next().and_then(|digit| (digit as char).to_digit(16));
			match (high, low) {
				(Some(high), Some(low)) => bytes.push((high * 16 + low) as u8),
				_ => return Some(encoded.to_string()),
			}
		} else {
			bytes.push(byte);
		}
	}
	Some(String::from_utf8_lossy(&bytes).to_string())
}

fn attachments(structure: &imap_proto::BodyStructure<'_>) -> Vec<AttachmentInfo> {
	use imap_proto::{BodyStructure, ContentEncoding};
	let mut found = Vec::new();
	let mut stack = vec![(structure, true)];
	while let Some((part, top)) = stack.pop() {
		let (common, other) = match part {
			BodyStructure::Multipart { common, bodies, .. } => {
				if common.ty.subtype.eq_ignore_ascii_case("encrypted") {
					continue;
				}
				stack.extend(bodies.iter().rev().map(|body| (body, false)));
				continue;
			}
			BodyStructure::Basic { common, other, .. }
			| BodyStructure::Text { common, other, .. }
			| BodyStructure::Message { common, other, .. } => (common, other),
		};
		let kind = format!("{}/{}", common.ty.ty, common.ty.subtype).to_ascii_lowercase();
		let disposition = common
			.disposition
			.as_ref()
			.map(|value| value.ty.to_ascii_lowercase());
		let name = common
			.disposition
			.as_ref()
			.and_then(|value| parameter(&value.params, "filename"))
			.or_else(|| parameter(&common.ty.params, "name"));
		let textual = kind == "text/plain" || kind == "text/html";
		let attached = match disposition.as_deref() {
			Some("attachment") => true,
			Some("inline") => other.id.is_none() && !textual && name.is_some(),
			_ => !textual && !(top && kind.starts_with("text/")),
		};
		if !attached
			|| kind == "application/pgp-signature"
			|| kind == "application/pgp-encrypted"
			|| kind == "application/pkcs7-signature"
		{
			continue;
		}
		let size = match other.transfer_encoding {
			ContentEncoding::Base64 => other.octets / 4 * 3,
			_ => other.octets,
		};
		found.push(AttachmentInfo {
			name: name.unwrap_or_default().chars().take(255).collect(),
			size,
		});
		if found.len() >= 50 {
			break;
		}
	}
	found
}

pub async fn flags(
	connection: &mut Connection,
	path: &str,
	uids: &[u32],
	changed_since: Option<u64>,
) -> Result<Vec<FlagState>, String> {
	let set = uid_set(uids)?;
	ensure(connection, path).await?;
	let query = match changed_since.filter(|_| connection.capabilities.condstore) {
		Some(modseq) => format!("(UID FLAGS MODSEQ) (CHANGEDSINCE {modseq})"),
		None => "(UID FLAGS)".to_string(),
	};
	let fetched: Vec<_> = connection
		.session
		.uid_fetch(set, query)
		.await
		.map_err(describe)?
		.try_collect()
		.await
		.map_err(describe)?;
	Ok(
		fetched
			.iter()
			.filter_map(|fetch| {
				Some(FlagState {
					uid: fetch.uid?,
					flags: fetch.flags().map(|flag| flag_name(&flag)).collect(),
					modseq: fetch.modseq,
				})
			})
			.collect(),
	)
}

pub async fn message(connection: &mut Connection, path: &str, uid: u32) -> Result<Vec<u8>, String> {
	ensure(connection, path).await?;
	let mut stream = connection
		.session
		.uid_fetch(uid.to_string(), "(UID BODY.PEEK[])")
		.await
		.map_err(describe)?;
	let mut body = None;
	while let Some(fetch) = stream.next().await {
		let fetch = fetch.map_err(describe)?;
		if fetch.uid == Some(uid) {
			body = fetch.body().map(<[u8]>::to_vec);
		}
	}
	body.ok_or_else(|| "The message is no longer on the server".to_string())
}

pub async fn store(
	connection: &mut Connection,
	path: &str,
	uids: &[u32],
	add: &[String],
	remove: &[String],
) -> Result<(), String> {
	let set = uid_set(uids)?;
	ensure(connection, path).await?;
	for (sign, flags) in [("+", add), ("-", remove)] {
		if flags.is_empty() {
			continue;
		}
		let query = format!("{sign}FLAGS.SILENT {}", flag_list(flags)?);
		let _: Vec<_> = connection
			.session
			.uid_store(&set, query)
			.await
			.map_err(describe)?
			.try_collect()
			.await
			.map_err(describe)?;
	}
	Ok(())
}

async fn expunge(connection: &mut Connection, set: &str) -> Result<(), String> {
	if connection.capabilities.uidplus {
		let _: Vec<_> = connection
			.session
			.uid_expunge(set)
			.await
			.map_err(describe)?
			.try_collect()
			.await
			.map_err(describe)?;
	} else {
		let _: Vec<_> = connection
			.session
			.expunge()
			.await
			.map_err(describe)?
			.try_collect()
			.await
			.map_err(describe)?;
	}
	Ok(())
}

pub async fn r#move(
	connection: &mut Connection,
	path: &str,
	uids: &[u32],
	target: &str,
) -> Result<(), String> {
	if !valid_path(target) {
		return Err("The folder name is invalid".to_string());
	}
	let set = uid_set(uids)?;
	ensure(connection, path).await?;
	if connection.capabilities.r#move {
		connection
			.session
			.uid_mv(&set, target)
			.await
			.map_err(describe)?;
		return Ok(());
	}
	connection
		.session
		.uid_copy(&set, target)
		.await
		.map_err(describe)?;
	let _: Vec<_> = connection
		.session
		.uid_store(&set, "+FLAGS.SILENT (\\Deleted)")
		.await
		.map_err(describe)?
		.try_collect()
		.await
		.map_err(describe)?;
	expunge(connection, &set).await
}

pub async fn delete(connection: &mut Connection, path: &str, uids: &[u32]) -> Result<(), String> {
	let set = uid_set(uids)?;
	ensure(connection, path).await?;
	let _: Vec<_> = connection
		.session
		.uid_store(&set, "+FLAGS.SILENT (\\Deleted)")
		.await
		.map_err(describe)?
		.try_collect()
		.await
		.map_err(describe)?;
	expunge(connection, &set).await
}

pub async fn append(
	connection: &mut Connection,
	path: &str,
	raw: &[u8],
	flags: &[String],
) -> Result<(), String> {
	if !valid_path(path) {
		return Err("The folder name is invalid".to_string());
	}
	let list = flag_list(flags)?;
	connection.selected = None;
	let session = &mut connection.session;
	let tag = session
		.run_command(format!("APPEND {} {list} {{{}}}", quote(path), raw.len()))
		.await
		.map_err(describe)?;
	loop {
		match next_reply(session, &tag).await? {
			Reply::Continue => break,
			Reply::Done(Ok(())) => return Err("The mail server refused the request".to_string()),
			Reply::Done(Err(error)) => return Err(error),
			Reply::Other => {}
		}
	}
	let stream = session.get_mut();
	stream.write_all(raw).await.map_err(io_error)?;
	stream.write_all(b"\r\n").await.map_err(io_error)?;
	stream.flush().await.map_err(io_error)?;
	loop {
		if let Reply::Done(result) = next_reply(session, &tag).await? {
			return result;
		}
	}
}

enum Reply {
	Continue,
	Done(Result<(), String>),
	Other,
}

async fn next_reply(
	session: &mut Session<Stream>,
	tag: &imap_proto::RequestId,
) -> Result<Reply, String> {
	let response = match session.read_response().await {
		Ok(Some(response)) => response,
		Ok(None) => return Err(LOST.to_string()),
		Err(error) => return Err(io_error(error)),
	};
	Ok(match response.parsed() {
		imap_proto::Response::Continue(_) => Reply::Continue,
		imap_proto::Response::Done {
			tag: done,
			status,
			outcome,
		} if done == tag => Reply::Done(match status {
			imap_proto::Status::Ok => Ok(()),
			_ => Err(refused(outcome.information.as_deref())),
		}),
		_ => Reply::Other,
	})
}

fn io_error(error: io::Error) -> String {
	use io::ErrorKind::{BrokenPipe, ConnectionAborted, ConnectionReset, UnexpectedEof};
	match error.kind() {
		UnexpectedEof | BrokenPipe | ConnectionReset | ConnectionAborted => LOST.to_string(),
		_ => format!("The connection to the mail server failed: {error}"),
	}
}

fn refused(text: Option<&str>) -> String {
	match text.map(str::trim).filter(|text| !text.is_empty()) {
		Some(text) => format!("The mail server answered: {text}"),
		None => "The mail server refused the request".to_string(),
	}
}

fn quote(value: &str) -> String {
	format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

pub fn search_query(text: &str) -> Option<String> {
	let cleaned: String = text
		.chars()
		.filter(|character| !character.is_control())
		.take(200)
		.collect();
	let cleaned = cleaned.trim();
	if cleaned.is_empty() {
		return None;
	}
	let quoted = cleaned.replace('\\', "\\\\").replace('"', "\\\"");
	Some(format!("CHARSET UTF-8 TEXT \"{quoted}\""))
}

pub async fn search(
	connection: &mut Connection,
	path: &str,
	text: &str,
) -> Result<Vec<u32>, String> {
	let query = search_query(text).ok_or_else(|| "Type something to search for".to_string())?;
	ensure(connection, path).await?;
	let mut found: Vec<u32> = connection
		.session
		.uid_search(query)
		.await
		.map_err(describe)?
		.into_iter()
		.collect();
	found.sort_unstable();
	Ok(found)
}

pub async fn create(connection: &mut Connection, name: &str) -> Result<String, String> {
	let cleaned = name.trim();
	if cleaned.is_empty() || cleaned.chars().any(char::is_control) || cleaned.len() > 200 {
		return Err("The folder name is invalid".to_string());
	}
	let path = utf7::encode(cleaned);
	connection.session.create(&path).await.map_err(describe)?;
	let _ = connection.session.subscribe(&path).await;
	Ok(path)
}

#[cfg(test)]
mod tests {
	use super::*;
	use imap_proto::{
		BodyContentCommon, BodyContentSinglePart, BodyStructure, ContentDisposition, ContentEncoding,
		ContentType,
	};
	use std::borrow::Cow;

	fn single(
		ty: &'static str,
		subtype: &'static str,
		disposition: Option<(&'static str, &'static str)>,
		encoding: ContentEncoding<'static>,
		octets: u32,
	) -> BodyStructure<'static> {
		BodyStructure::Basic {
			common: BodyContentCommon {
				ty: ContentType {
					ty: Cow::Borrowed(ty),
					subtype: Cow::Borrowed(subtype),
					params: None,
				},
				disposition: disposition.map(|(kind, name)| ContentDisposition {
					ty: Cow::Borrowed(kind),
					params: Some(vec![(Cow::Borrowed("filename*"), Cow::Borrowed(name))]),
				}),
				language: None,
				location: None,
			},
			other: BodyContentSinglePart {
				id: None,
				md5: None,
				description: None,
				transfer_encoding: encoding,
				octets,
			},
			extension: None,
		}
	}

	#[test]
	fn finds_attachments_in_body_structures() {
		let structure = BodyStructure::Multipart {
			common: BodyContentCommon {
				ty: ContentType {
					ty: Cow::Borrowed("multipart"),
					subtype: Cow::Borrowed("mixed"),
					params: None,
				},
				disposition: None,
				language: None,
				location: None,
			},
			bodies: vec![
				single("text", "plain", None, ContentEncoding::SevenBit, 40),
				single(
					"application",
					"pdf",
					Some(("attachment", "utf-8''Ra%C4%8Dun.pdf")),
					ContentEncoding::Base64,
					400,
				),
				single(
					"application",
					"pgp-signature",
					None,
					ContentEncoding::SevenBit,
					300,
				),
			],
			extension: None,
		};
		assert_eq!(
			attachments(&structure),
			vec![AttachmentInfo {
				name: "Račun.pdf".into(),
				size: 300
			}]
		);
		assert!(
			attachments(&single(
				"text",
				"plain",
				None,
				ContentEncoding::SevenBit,
				10
			))
			.is_empty()
		);
	}

	#[test]
	fn compacts_uid_sets() {
		assert_eq!(uid_set(&[5, 1, 2, 3, 9, 10, 3]).unwrap(), "1:3,5,9:10");
		assert_eq!(uid_set(&[7]).unwrap(), "7");
		assert!(uid_set(&[]).is_err());
		assert!(uid_set(&[0]).is_err());
	}

	#[test]
	fn accepts_only_safe_flags() {
		assert_eq!(
			flag_list(&["\\Seen".to_string(), "$Forwarded".to_string()]).unwrap(),
			"(\\Seen $Forwarded)"
		);
		assert_eq!(
			flag_list(&["slu&AX4-ba".to_string(), "$label1".to_string()]).unwrap(),
			"(slu&AX4-ba $label1)"
		);
		assert!(flag_list(&["\\Seen) (x".to_string()]).is_err());
		assert!(flag_list(&["\\Recent".to_string()]).is_err());
	}

	#[test]
	fn quotes_search_text() {
		assert_eq!(
			search_query(" invoice \"march\" ").unwrap(),
			"CHARSET UTF-8 TEXT \"invoice \\\"march\\\"\""
		);
		assert_eq!(search_query("a\r\nb").unwrap(), "CHARSET UTF-8 TEXT \"ab\"");
		assert!(search_query("  ").is_none());
	}

	#[test]
	fn refuses_folder_names_that_break_commands() {
		assert!(valid_path("INBOX"));
		assert!(valid_path("&AMk-l&AOk-ments"));
		assert!(!valid_path("a\r\nb"));
		assert!(!valid_path("Pošta"));
	}

	async fn closing(answers: usize) -> Session<Checked<tokio::io::DuplexStream>> {
		use tokio::io::AsyncBufReadExt;
		let (near, far) = tokio::io::duplex(4096);
		tokio::spawn(async move {
			let (read, mut write) = tokio::io::split(far);
			let mut lines = tokio::io::BufReader::new(read).lines();
			write.write_all(b"* OK ready\r\n").await.unwrap();
			for _ in 0..answers {
				let Ok(Some(line)) = lines.next_line().await else {
					return;
				};
				let tag = line.split(' ').next().unwrap_or_default().to_string();
				write
					.write_all(format!("{tag} OK done\r\n").as_bytes())
					.await
					.unwrap();
			}
			let _ = lines.next_line().await;
		});
		let mut client = Client::new(Checked(near));
		client.read_response().await.unwrap();
		client
			.login("user", "secret")
			.await
			.map_err(|(error, _)| error)
			.unwrap()
	}

	fn lost<T>(result: Result<T, async_imap::error::Error>) -> bool {
		matches!(result.map_err(describe), Err(error) if error == LOST)
	}

	#[tokio::test]
	async fn an_answered_command_passes_through() {
		let mut session = closing(2).await;
		assert!(session.noop().await.is_ok());
		assert!(lost(session.noop().await));
	}

	#[tokio::test]
	async fn a_closed_connection_is_an_error_and_never_an_empty_answer() {
		assert!(lost(closing(1).await.noop().await));
		assert!(lost(closing(1).await.select("INBOX").await));
		assert!(lost(
			closing(1).await.status("INBOX", "(MESSAGES UNSEEN)").await
		));
		assert!(lost(closing(1).await.uid_search("ALL").await));

		let mut session = closing(1).await;
		let fetched = session.uid_fetch("1:4", "(UID FLAGS)").await.unwrap();
		assert!(lost(fetched.try_collect::<Vec<_>>().await));

		let mut session = closing(1).await;
		let stored = session
			.uid_store("1", "+FLAGS.SILENT (\\Seen)")
			.await
			.unwrap();
		assert!(lost(stored.try_collect::<Vec<_>>().await));

		let mut session = closing(1).await;
		let removed = session.uid_expunge("1").await.unwrap();
		assert!(lost(removed.try_collect::<Vec<_>>().await));

		let mut session = closing(1).await;
		let names = session.list(Some(""), Some("*")).await.unwrap();
		assert!(lost(names.try_collect::<Vec<_>>().await));
	}
}
