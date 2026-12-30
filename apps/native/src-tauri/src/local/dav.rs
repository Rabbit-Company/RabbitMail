use super::account::{self, Account, Auth};
use super::{http, secret, tls};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Runtime};
use url::Url;

const METHODS: [&str; 6] = ["PROPFIND", "REPORT", "GET", "PUT", "DELETE", "OPTIONS"];
const CONTENT_TYPES: [&str; 3] = [
	"application/xml; charset=utf-8",
	"text/calendar; charset=utf-8",
	"text/vcard; charset=utf-8",
];
const LIMIT: u64 = 16 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
	pub username: String,
	pub hosts: Vec<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub calendar_home: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub contact_home: Option<String>,
	#[serde(default)]
	pub own_password: bool,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub pinned_certificate: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
	method: String,
	url: String,
	#[serde(default)]
	body: String,
	depth: Option<String>,
	if_match: Option<String>,
	if_none_match: Option<String>,
	content_type: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
	username: String,
	password: Option<String>,
	pinned_certificate: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Answer {
	status: u16,
	body: String,
	etag: Option<String>,
	location: Option<String>,
}

fn file<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<PathBuf, String> {
	if !account::valid_id(id) {
		return Err("The account identifier is invalid".to_string());
	}
	let directory = account::directory(app)?.join("dav");
	std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
	Ok(directory.join(format!("{id}.json")))
}

pub fn read<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<Option<Config>, String> {
	match std::fs::read(file(app, id)?) {
		Ok(data) => serde_json::from_slice(&data)
			.map(Some)
			.map_err(|_| "The calendar settings are damaged".to_string()),
		Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
		Err(error) => Err(error.to_string()),
	}
}

fn write<R: Runtime>(app: &AppHandle<R>, id: &str, config: &Config) -> Result<(), String> {
	let target = file(app, id)?;
	let temporary = target.with_extension("json.tmp");
	std::fs::write(
		&temporary,
		serde_json::to_vec_pretty(config).map_err(|error| error.to_string())?,
	)
	.map_err(|error| error.to_string())?;
	std::fs::rename(&temporary, &target).map_err(|error| error.to_string())
}

pub async fn remove<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<(), String> {
	secret::clear(app, id, "dav").await?;
	match std::fs::remove_file(file(app, id)?) {
		Ok(()) => Ok(()),
		Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
		Err(error) => Err(error.to_string()),
	}
}

fn within(host: &str, base: &str) -> bool {
	!base.is_empty() && (host == base || host.ends_with(&format!(".{base}")))
}

const FAMILIES: [(&str, &str); 3] = [
	("fastmail.com", "fastmail.com"),
	("mail.me.com", "icloud.com"),
	("mailbox.org", "mailbox.org"),
];

pub fn related(account: &Account, host: &str) -> bool {
	let host = host.to_ascii_lowercase();
	let imap = account.imap.host.to_ascii_lowercase();
	if host == imap || host == account.smtp.host.to_ascii_lowercase() {
		return true;
	}
	FAMILIES
		.iter()
		.any(|(mail, dav)| within(&imap, mail) && within(&host, dav))
}

fn validate(account: &Account, config: &Config) -> Result<(), String> {
	if config.username.trim().is_empty()
		|| config.username.len() > 320
		|| config.username.chars().any(char::is_control)
	{
		return Err("Enter the user name for your calendar server".to_string());
	}
	if config.hosts.is_empty()
		|| config.hosts.len() > 4
		|| !config.hosts.iter().all(|host| account::valid_host(host))
	{
		return Err("The calendar server address is invalid".to_string());
	}
	for home in [&config.calendar_home, &config.contact_home]
		.into_iter()
		.flatten()
	{
		let url = Url::parse(home).map_err(|_| "The calendar server address is invalid".to_string())?;
		if url.scheme() != "https"
			|| !config
				.hosts
				.iter()
				.any(|host| Some(host.as_str()) == url.host_str())
		{
			return Err("The calendar server address is invalid".to_string());
		}
	}
	if config.calendar_home.is_none() && config.contact_home.is_none() {
		return Err("No calendars or address books were found".to_string());
	}
	if let Some(pinned) = &config.pinned_certificate
		&& !tls::valid_fingerprint(pinned)
	{
		return Err("The certificate fingerprint is invalid".to_string());
	}
	if !config.own_password
		&& (account.auth != Auth::Password || !config.hosts.iter().all(|host| related(account, host)))
	{
		return Err("Enter the password for your calendar server".to_string());
	}
	Ok(())
}

pub async fn save<R: Runtime>(
	app: &AppHandle<R>,
	account: &Account,
	mut config: Config,
	password: Option<String>,
) -> Result<Config, String> {
	let password = password.filter(|value| !value.is_empty());
	config.own_password = password.is_some();
	config.username = config.username.trim().to_string();
	for host in config.hosts.iter_mut() {
		*host = host.to_ascii_lowercase();
	}
	config.hosts.sort();
	config.hosts.dedup();
	validate(account, &config)?;
	match &password {
		Some(value) => secret::set(app, &account.id, "dav", value).await?,
		None => secret::clear(app, &account.id, "dav").await?,
	}
	write(app, &account.id, &config)?;
	Ok(config)
}

async fn mail_password<R: Runtime>(
	app: &AppHandle<R>,
	account: &Account,
) -> Result<String, String> {
	if account.auth != Auth::Password {
		return Err("Enter the password for your calendar server".to_string());
	}
	secret::get(app, &account.id, "imap")
		.await?
		.ok_or_else(|| "The password for this account is missing".to_string())
}

fn header(value: Option<String>) -> Result<Option<String>, String> {
	match value {
		Some(text) if text.len() > 512 || text.bytes().any(|byte| byte < 0x20 || byte == 0x7f) => {
			Err("The request is invalid".to_string())
		}
		other => Ok(other),
	}
}

pub async fn request<R: Runtime>(
	app: &AppHandle<R>,
	account: &Account,
	request: Request,
	setup: Option<Setup>,
) -> Result<Answer, String> {
	let method = request.method.to_ascii_uppercase();
	if !METHODS.contains(&method.as_str()) {
		return Err("The request is invalid".to_string());
	}
	let url = Url::parse(&request.url).map_err(|_| "The address is invalid".to_string())?;
	if url.scheme() != "https" {
		return Err("Only secure addresses can be used".to_string());
	}
	let host = url
		.host_str()
		.ok_or("The address is invalid")?
		.to_ascii_lowercase();
	let imap_pin = (host == account.imap.host.to_ascii_lowercase())
		.then(|| account.imap.pinned_certificate.clone())
		.flatten();

	let (username, password, pinned) = match setup {
		Some(setup) => {
			let password = match setup.password.filter(|value| !value.is_empty()) {
				Some(value) => value,
				None if related(account, &host) => mail_password(app, account).await?,
				None => return Err("Enter the password for your calendar server".to_string()),
			};
			let pinned = match setup.pinned_certificate {
				Some(value) if tls::valid_fingerprint(&value) => Some(value),
				Some(_) => return Err("The certificate fingerprint is invalid".to_string()),
				None => imap_pin,
			};
			(setup.username, password, pinned)
		}
		None => {
			let config =
				read(app, &account.id)?.ok_or("Calendars and contacts are not set up for this account")?;
			if !config.hosts.contains(&host) {
				return Err("This address is not part of your calendar server".to_string());
			}
			let password = if config.own_password {
				secret::get(app, &account.id, "dav")
					.await?
					.ok_or("The calendar password is missing. Connect your calendars again")?
			} else {
				mail_password(app, account).await?
			};
			(
				config.username,
				password,
				config.pinned_certificate.or(imap_pin),
			)
		}
	};

	let content_type = header(request.content_type)?;
	if let Some(kind) = &content_type
		&& !CONTENT_TYPES.contains(&kind.as_str())
	{
		return Err("The request is invalid".to_string());
	}
	let depth = header(request.depth)?;
	if let Some(value) = &depth
		&& !["0", "1"].contains(&value.as_str())
	{
		return Err("The request is invalid".to_string());
	}
	let mut headers = vec![
		(
			"Authorization",
			format!(
				"Basic {}",
				STANDARD.encode(format!("{username}:{password}"))
			),
		),
		(
			"Accept",
			"application/xml, text/xml, text/calendar, text/vcard".to_string(),
		),
	];
	if let Some(value) = depth {
		headers.push(("Depth", value));
	}
	if let Some(value) = header(request.if_match)? {
		headers.push(("If-Match", value));
	}
	if let Some(value) = header(request.if_none_match)? {
		headers.push(("If-None-Match", value));
	}
	if let Some(value) = content_type {
		headers.push(("Content-Type", value));
	}

	let response = http::send(http::Request {
		method: &method,
		url: &url,
		headers: &headers,
		body: request.body.as_bytes(),
		limit: LIMIT,
		pinned: pinned.as_deref(),
	})
	.await?;
	let location = response
		.header("location")
		.and_then(|value| url.join(value).ok())
		.map(|value| value.to_string());
	Ok(Answer {
		status: response.status,
		etag: response.header("etag").map(str::to_string),
		location,
		body: response.body,
	})
}

#[cfg(test)]
mod tests {
	use super::super::account::{Security, Server};
	use super::*;

	fn account(email: &str, imap: &str, auth: Auth) -> Account {
		let server = |host: &str| Server {
			host: host.to_string(),
			port: 993,
			security: Security::Tls,
			username: email.to_string(),
			pinned_certificate: None,
		};
		Account {
			id: "abcdefgh12".to_string(),
			email: email.to_string(),
			display_name: String::new(),
			imap: server(imap),
			smtp: server(imap),
			auth,
			oauth_provider: None,
			jmap: None,
		}
	}

	#[test]
	fn limits_the_mail_password_to_the_mail_servers() {
		let fastmail = account("me@fastmail.com", "imap.fastmail.com", Auth::Password);
		assert!(related(&fastmail, "caldav.fastmail.com"));
		assert!(related(&fastmail, "carddav.fastmail.com"));
		assert!(!related(&fastmail, "fastmail.com.evil.example"));
		assert!(!related(&fastmail, "evilfastmail.com"));
		let custom = account("ana@example.org", "mail.example.org", Auth::Password);
		assert!(related(&custom, "mail.example.org"));
		assert!(!related(&custom, "example.org"));
		assert!(!related(&custom, "www.example.org"));
		assert!(!related(&custom, "dav.example.org"));
		let hosted = account("ana@example.org", "imap.fastmail.com", Auth::Password);
		assert!(!related(&hosted, "example.org"));
		assert!(related(&hosted, "caldav.fastmail.com"));
		let ip = account("ana@example.org", "10.0.2.2", Auth::Password);
		assert!(related(&ip, "10.0.2.2"));
		assert!(!related(&ip, "1.0.2.2"));
		let apple = account("me@icloud.com", "imap.mail.me.com", Auth::Password);
		assert!(related(&apple, "caldav.icloud.com"));
		assert!(related(&apple, "p42-contacts.icloud.com"));
		assert!(!related(&apple, "icloud.com.evil.example"));
	}

	#[test]
	fn validates_saved_settings() {
		let custom = account("ana@example.org", "mail.example.org", Auth::Password);
		let config = |hosts: &[&str], own_password: bool| Config {
			username: "ana@example.org".to_string(),
			hosts: hosts.iter().map(|host| host.to_string()).collect(),
			calendar_home: Some(format!("https://{}/dav/cal/", hosts[0])),
			contact_home: None,
			own_password,
			pinned_certificate: None,
		};
		assert!(validate(&custom, &config(&["mail.example.org"], false)).is_ok());
		assert!(validate(&custom, &config(&["dav.other.net"], false)).is_err());
		assert!(validate(&custom, &config(&["dav.other.net"], true)).is_ok());
		let mut wrong_home = config(&["mail.example.org"], false);
		wrong_home.calendar_home = Some("https://elsewhere.example/dav/".to_string());
		assert!(validate(&custom, &wrong_home).is_err());
		let oauth = account("ana@gmail.com", "imap.gmail.com", Auth::Oauth);
		assert!(validate(&oauth, &config(&["imap.gmail.com"], false)).is_err());
	}
}
