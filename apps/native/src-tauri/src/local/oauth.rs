use super::account::Account;
use super::secret;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Runtime};
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;
use url::form_urlencoded::Serializer;

struct Provider {
	authorize: &'static str,
	token: &'static str,
	scope: &'static str,
	client_id: Option<&'static str>,
	client_secret: Option<&'static str>,
}

fn provider(name: &str) -> Option<Provider> {
	match name {
		"google" => Some(Provider {
			authorize: "https://accounts.google.com/o/oauth2/v2/auth",
			token: "https://oauth2.googleapis.com/token",
			scope: "https://mail.google.com/",
			client_id: option_env!("RABBITMAIL_GOOGLE_CLIENT_ID"),
			client_secret: option_env!("RABBITMAIL_GOOGLE_CLIENT_SECRET"),
		}),
		"microsoft" => Some(Provider {
			authorize: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
			token: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
			scope: "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access",
			client_id: option_env!("RABBITMAIL_MICROSOFT_CLIENT_ID"),
			client_secret: None,
		}),
		_ => None,
	}
}

pub fn configured() -> Vec<&'static str> {
	["google", "microsoft"]
		.into_iter()
		.filter(|name| {
			provider(name)
				.and_then(|provider| provider.client_id)
				.is_some_and(|id| !id.is_empty())
		})
		.collect()
}

fn tokens() -> &'static Mutex<HashMap<String, (String, Instant)>> {
	static TOKENS: OnceLock<Mutex<HashMap<String, (String, Instant)>>> = OnceLock::new();
	TOKENS.get_or_init(Default::default)
}

pub fn forget(id: &str) {
	if let Ok(mut map) = tokens().lock() {
		map.remove(id);
	}
}

fn random(length: usize) -> Result<String, String> {
	let mut bytes = vec![0u8; length];
	getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
	Ok(URL_SAFE_NO_PAD.encode(bytes))
}

struct Grant {
	access: String,
	refresh: Option<String>,
	expires: Duration,
}

async fn exchange(provider: &Provider, fields: &[(&str, &str)]) -> Result<Grant, String> {
	let client_id = provider
		.client_id
		.ok_or("This sign-in is not set up in this build")?;
	let body = {
		let mut form = Serializer::new(String::new());
		form.append_pair("client_id", client_id);
		if let Some(secret) = provider.client_secret {
			form.append_pair("client_secret", secret);
		}
		for (name, value) in fields {
			form.append_pair(name, value);
		}
		form.finish()
	};
	let response = super::http::request(
		"POST",
		provider.token,
		Some("application/x-www-form-urlencoded"),
		&body,
	)
	.await?;
	let value: serde_json::Value = serde_json::from_str(&response.body)
		.map_err(|_| "The sign-in service sent an unexpected answer".to_string())?;
	if response.status != 200 {
		let reason = value
			.get("error_description")
			.or_else(|| value.get("error"))
			.and_then(serde_json::Value::as_str)
			.unwrap_or("unknown error");
		return Err(format!("The sign-in service refused: {reason}"));
	}
	let access = value
		.get("access_token")
		.and_then(serde_json::Value::as_str)
		.ok_or("The sign-in service sent no access token")?;
	Ok(Grant {
		access: access.to_string(),
		refresh: value
			.get("refresh_token")
			.and_then(serde_json::Value::as_str)
			.map(str::to_string),
		expires: Duration::from_secs(
			value
				.get("expires_in")
				.and_then(serde_json::Value::as_u64)
				.unwrap_or(3600)
				.saturating_sub(120),
		),
	})
}

fn remember(id: &str, grant: &Grant) {
	if let Ok(mut map) = tokens().lock() {
		map.insert(
			id.to_string(),
			(grant.access.clone(), Instant::now() + grant.expires),
		);
	}
}

fn query_value(target: &str, name: &str) -> Option<String> {
	let url = Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
	url
		.query_pairs()
		.find(|(key, _)| key == name)
		.map(|(_, value)| value.to_string())
}

const DONE_PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>RabbitMail</title><body style=\"font-family:sans-serif;padding:40px\"><h1>You are signed in</h1><p>You can close this tab and return to RabbitMail.</p></body>";
const FAILED_PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>RabbitMail</title><body style=\"font-family:sans-serif;padding:40px\"><h1>Sign-in did not finish</h1><p>Return to RabbitMail and try again.</p></body>";

async fn wait_for_code(listener: TcpListener, state: &str) -> Result<String, String> {
	loop {
		let (mut socket, _) = listener.accept().await.map_err(|error| error.to_string())?;
		let mut buffer = vec![0u8; 8192];
		let read = tokio::time::timeout(Duration::from_secs(10), socket.read(&mut buffer))
			.await
			.ok()
			.and_then(Result::ok)
			.unwrap_or(0);
		let request = String::from_utf8_lossy(&buffer[..read]).to_string();
		let target = request
			.lines()
			.next()
			.and_then(|line| line.split_whitespace().nth(1))
			.unwrap_or("/")
			.to_string();
		if !target.starts_with("/callback") {
			let _ = socket
				.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
				.await;
			continue;
		}
		let code = query_value(&target, "code")
			.filter(|_| query_value(&target, "state").as_deref() == Some(state));
		let page = if code.is_some() {
			DONE_PAGE
		} else {
			FAILED_PAGE
		};
		let _ = socket
			.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}", page.len()).as_bytes())
			.await;
		return match code {
			Some(code) => Ok(code),
			None => Err(
				query_value(&target, "error_description")
					.or_else(|| query_value(&target, "error"))
					.map(|reason| format!("Sign-in was not completed: {reason}"))
					.unwrap_or_else(|| "Sign-in was not completed".to_string()),
			),
		};
	}
}

pub async fn sign_in<R: Runtime>(
	app: &AppHandle<R>,
	id: &str,
	name: &str,
	email: &str,
) -> Result<(), String> {
	let provider = provider(name).ok_or("This sign-in provider is not supported")?;
	let client_id = provider
		.client_id
		.filter(|value| !value.is_empty())
		.ok_or("This sign-in is not set up in this build")?;
	let listener = TcpListener::bind("127.0.0.1:0")
		.await
		.map_err(|error| error.to_string())?;
	let port = listener
		.local_addr()
		.map_err(|error| error.to_string())?
		.port();
	let redirect = format!("http://127.0.0.1:{port}/callback");
	let verifier = random(48)?;
	let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
	let state = random(24)?;

	let mut url = Url::parse(provider.authorize).map_err(|error| error.to_string())?;
	url
		.query_pairs_mut()
		.append_pair("client_id", client_id)
		.append_pair("response_type", "code")
		.append_pair("redirect_uri", &redirect)
		.append_pair("scope", provider.scope)
		.append_pair("state", &state)
		.append_pair("code_challenge", &challenge)
		.append_pair("code_challenge_method", "S256")
		.append_pair("login_hint", email);
	if name == "google" {
		url
			.query_pairs_mut()
			.append_pair("access_type", "offline")
			.append_pair("prompt", "consent");
	} else {
		url
			.query_pairs_mut()
			.append_pair("prompt", "select_account");
	}
	app
		.opener()
		.open_url(url.as_str(), None::<&str>)
		.map_err(|error| error.to_string())?;

	let code = tokio::time::timeout(Duration::from_secs(300), wait_for_code(listener, &state))
		.await
		.map_err(|_| "Sign-in took too long. Try again".to_string())??;
	let grant = exchange(
		&provider,
		&[
			("grant_type", "authorization_code"),
			("code", &code),
			("redirect_uri", &redirect),
			("code_verifier", &verifier),
		],
	)
	.await?;
	let refresh = grant
		.refresh
		.clone()
		.ok_or("The sign-in service did not allow offline access")?;
	secret::set(app, id, "refresh", &refresh).await?;
	remember(id, &grant);
	Ok(())
}

#[cfg(any(target_os = "android", test))]
pub async fn refresh_access(name: &str, refresh: &str) -> Result<(String, Option<String>), String> {
	let provider = provider(name).ok_or("This sign-in provider is not supported")?;
	let grant = exchange(
		&provider,
		&[("grant_type", "refresh_token"), ("refresh_token", refresh)],
	)
	.await?;
	let rotated = grant.refresh.filter(|value| value != refresh);
	Ok((grant.access, rotated))
}

pub async fn access_token<R: Runtime>(
	app: &AppHandle<R>,
	account: &Account,
) -> Result<String, String> {
	if let Some((token, expires)) = tokens()
		.lock()
		.ok()
		.and_then(|map| map.get(&account.id).cloned())
		&& expires > Instant::now()
	{
		return Ok(token);
	}
	let name = account
		.oauth_provider
		.as_deref()
		.ok_or("This account has no sign-in provider")?;
	let provider = provider(name).ok_or("This sign-in provider is not supported")?;
	let refresh = secret::get(app, &account.id, "refresh")
		.await?
		.ok_or("Sign in to this account again")?;
	let grant = exchange(
		&provider,
		&[("grant_type", "refresh_token"), ("refresh_token", &refresh)],
	)
	.await
	.map_err(|error| format!("{error}. Sign in to this account again"))?;
	if let Some(rotated) = &grant.refresh
		&& rotated != &refresh
	{
		secret::set(app, &account.id, "refresh", rotated).await?;
	}
	remember(&account.id, &grant);
	Ok(grant.access)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn reads_callback_values() {
		assert_eq!(
			query_value("/callback?code=abc%20d&state=xyz", "code").as_deref(),
			Some("abc d")
		);
		assert_eq!(
			query_value("/callback?error=access_denied", "error").as_deref(),
			Some("access_denied")
		);
		assert!(query_value("/callback", "code").is_none());
	}

	#[test]
	fn makes_url_safe_random_values() {
		let value = random(32).unwrap();
		assert!(
			value
				.bytes()
				.all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
		);
		assert_ne!(value, random(32).unwrap());
	}
}
