use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Manager, Runtime};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Security {
	Tls,
	Starttls,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Server {
	pub host: String,
	pub port: u16,
	pub security: Security,
	pub username: String,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub pinned_certificate: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Auth {
	#[default]
	Password,
	Oauth,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Jmap {
	pub url: String,
	pub username: String,
	#[serde(default, skip_serializing_if = "std::ops::Not::not")]
	pub token: bool,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub pinned_certificate: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
	pub id: String,
	pub email: String,
	#[serde(default)]
	pub display_name: String,
	pub imap: Server,
	pub smtp: Server,
	#[serde(default)]
	pub auth: Auth,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub oauth_provider: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub jmap: Option<Jmap>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Secrets {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub imap_password: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub smtp_password: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub refresh_token: Option<String>,
}

pub fn valid_id(id: &str) -> bool {
	(8..=32).contains(&id.len())
		&& id
			.bytes()
			.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
}

pub fn valid_host(host: &str) -> bool {
	!host.is_empty()
		&& host.len() <= 253
		&& !host.starts_with('-')
		&& !host.starts_with('.')
		&& !host.ends_with('-')
		&& host
			.bytes()
			.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b':' | b'[' | b']'))
}

pub fn valid_email(email: &str) -> bool {
	let Some((local, domain)) = email.rsplit_once('@') else {
		return false;
	};
	!local.is_empty()
		&& email.len() <= 320
		&& valid_host(domain)
		&& domain.contains('.')
		&& !email.chars().any(|character| {
			character.is_whitespace()
				|| character.is_control()
				|| matches!(character, '<' | '>' | '"' | ',')
		})
}

fn clean(value: &str, limit: usize) -> bool {
	value.len() <= limit && !value.chars().any(char::is_control)
}

impl Server {
	fn validate(&self, label: &str) -> Result<(), String> {
		if !valid_host(&self.host) {
			return Err(format!("The {label} server name is invalid"));
		}
		if self.port == 0 {
			return Err(format!("The {label} port is invalid"));
		}
		if self.username.is_empty() || !clean(&self.username, 320) {
			return Err(format!("The {label} user name is invalid"));
		}
		if let Some(pin) = &self.pinned_certificate
			&& !super::tls::valid_fingerprint(pin)
		{
			return Err(format!("The trusted {label} certificate is invalid"));
		}
		Ok(())
	}
}

impl Jmap {
	fn validate(&self) -> Result<(), String> {
		let url =
			url::Url::parse(&self.url).map_err(|_| "The JMAP server address is invalid".to_string())?;
		let host = url.host_str().unwrap_or("");
		if self.url.len() > 2048
			|| url.scheme() != "https"
			|| !url.username().is_empty()
			|| url.password().is_some()
			|| !valid_host(host)
		{
			return Err("The JMAP server address is invalid".to_string());
		}
		if self.username.is_empty() || !clean(&self.username, 320) || self.username.contains(':') {
			return Err("The JMAP user name is invalid".to_string());
		}
		if let Some(pin) = &self.pinned_certificate
			&& !super::tls::valid_fingerprint(pin)
		{
			return Err("The trusted JMAP certificate is invalid".to_string());
		}
		Ok(())
	}
}

pub fn oauth_hosts(provider: Option<&str>) -> Option<&'static [&'static str]> {
	match provider {
		Some("google") => Some(&["imap.gmail.com", "smtp.gmail.com"]),
		Some("microsoft") => Some(&[
			"outlook.office365.com",
			"smtp.office365.com",
			"smtp-mail.outlook.com",
		]),
		_ => None,
	}
}

impl Account {
	pub fn validate(&self) -> Result<(), String> {
		if !valid_id(&self.id) {
			return Err("The account identifier is invalid".to_string());
		}
		if !valid_email(&self.email) {
			return Err("The email address is invalid".to_string());
		}
		if !clean(&self.display_name, 200) {
			return Err("The display name is invalid".to_string());
		}
		if self.auth == Auth::Oauth {
			let hosts =
				oauth_hosts(self.oauth_provider.as_deref()).ok_or("The sign-in provider is invalid")?;
			if !hosts.contains(&self.imap.host.as_str()) || !hosts.contains(&self.smtp.host.as_str()) {
				return Err("This sign-in only works with the provider's own mail servers".to_string());
			}
		}
		if let Some(jmap) = &self.jmap {
			if self.auth != Auth::Password {
				return Err("A JMAP account signs in with a password".to_string());
			}
			jmap.validate()?;
		}
		self.imap.validate("IMAP")?;
		self.smtp.validate("SMTP")
	}
}

impl Secrets {
	pub fn validate(&self) -> Result<(), String> {
		for value in [&self.imap_password, &self.smtp_password]
			.into_iter()
			.flatten()
		{
			if value.is_empty() || value.len() > 1024 || value.contains(['\r', '\n', '\0']) {
				return Err("The password is invalid".to_string());
			}
		}
		if let Some(token) = &self.refresh_token
			&& (token.is_empty() || token.len() > 8192 || token.chars().any(char::is_control))
		{
			return Err("The sign-in token is invalid".to_string());
		}
		Ok(())
	}
}

pub(super) fn directory<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
	let directory = app
		.path()
		.app_data_dir()
		.map_err(|error| error.to_string())?
		.join("accounts");
	std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
	Ok(directory)
}

fn path<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<PathBuf, String> {
	if !valid_id(id) {
		return Err("The account identifier is invalid".to_string());
	}
	Ok(directory(app)?.join(format!("{id}.json")))
}

#[cfg(target_os = "android")]
pub fn directory_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
	directory(app)
}

pub fn read<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<Account, String> {
	read_from(&directory(app)?, id)
}

pub fn read_from(directory: &std::path::Path, id: &str) -> Result<Account, String> {
	if !valid_id(id) {
		return Err("The account identifier is invalid".to_string());
	}
	let data = std::fs::read(directory.join(format!("{id}.json")))
		.map_err(|_| "This account is not set up on this device".to_string())?;
	let account: Account =
		serde_json::from_slice(&data).map_err(|_| "The account settings are damaged".to_string())?;
	if account.id != id {
		return Err("The account settings are damaged".to_string());
	}
	account.validate()?;
	Ok(account)
}

pub fn write<R: Runtime>(app: &AppHandle<R>, account: &Account) -> Result<(), String> {
	account.validate()?;
	let target = path(app, &account.id)?;
	let temporary = target.with_extension("json.tmp");
	let data = serde_json::to_vec_pretty(account).map_err(|error| error.to_string())?;
	std::fs::write(&temporary, data).map_err(|error| error.to_string())?;
	std::fs::rename(&temporary, &target).map_err(|error| error.to_string())
}

pub fn remove<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<(), String> {
	match std::fs::remove_file(path(app, id)?) {
		Ok(()) => Ok(()),
		Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
		Err(error) => Err(error.to_string()),
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn server() -> Server {
		Server {
			host: "imap.example.com".to_string(),
			port: 993,
			security: Security::Tls,
			username: "ana@example.com".to_string(),
			pinned_certificate: None,
		}
	}

	fn account() -> Account {
		Account {
			id: "k3x9q2m7a1".to_string(),
			email: "ana@example.com".to_string(),
			display_name: "Ana".to_string(),
			imap: server(),
			smtp: Server {
				port: 465,
				..server()
			},
			auth: Auth::Password,
			oauth_provider: None,
			jmap: None,
		}
	}

	#[test]
	fn accepts_valid_accounts() {
		assert!(account().validate().is_ok());
	}

	#[test]
	fn keeps_sign_in_tokens_on_the_provider_servers() {
		let mut google = account();
		google.auth = Auth::Oauth;
		google.oauth_provider = Some("google".to_string());
		assert!(google.validate().is_err());
		google.imap.host = "imap.gmail.com".to_string();
		google.smtp.host = "smtp.gmail.com".to_string();
		assert!(google.validate().is_ok());
		google.smtp.host = "smtp.evil.example".to_string();
		assert!(google.validate().is_err());
		google.smtp.host = "smtp-mail.outlook.com".to_string();
		assert!(google.validate().is_err());
	}

	#[test]
	fn refuses_bad_settings() {
		assert!(
			Account {
				id: "short".to_string(),
				..account()
			}
			.validate()
			.is_err()
		);
		assert!(
			Account {
				email: "ana".to_string(),
				..account()
			}
			.validate()
			.is_err()
		);
		assert!(
			Account {
				email: "ana smith@example.com".to_string(),
				..account()
			}
			.validate()
			.is_err()
		);
		assert!(
			Account {
				imap: Server {
					host: "imap example".to_string(),
					..server()
				},
				..account()
			}
			.validate()
			.is_err()
		);
		assert!(
			Account {
				imap: Server {
					port: 0,
					..server()
				},
				..account()
			}
			.validate()
			.is_err()
		);
		assert!(
			Account {
				smtp: Server {
					pinned_certificate: Some("abc".to_string()),
					..server()
				},
				..account()
			}
			.validate()
			.is_err()
		);
		assert!(
			Account {
				auth: Auth::Oauth,
				..account()
			}
			.validate()
			.is_err()
		);
	}

	#[test]
	fn refuses_passwords_that_break_commands() {
		let secrets = Secrets {
			imap_password: Some("a\r\nb".to_string()),
			..Secrets::default()
		};
		assert!(secrets.validate().is_err());
		assert!(
			Secrets {
				imap_password: Some("correct horse".to_string()),
				..Secrets::default()
			}
			.validate()
			.is_ok()
		);
	}
}
