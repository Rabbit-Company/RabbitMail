use url::Url;

#[cfg(desktop)]
const KEYCHAIN_SERVICE: &str = "com.rabbitcompany.rabbitmail.session";

pub fn server_origin(server: &str) -> Result<String, String> {
	let url = Url::parse(server).map_err(|_| "The server address is invalid".to_string())?;

	if !matches!(url.scheme(), "https" | "http")
		|| url.host_str().is_none()
		|| !url.username().is_empty()
		|| url.password().is_some()
	{
		return Err("The server address is invalid".to_string());
	}

	Ok(url.origin().ascii_serialization())
}

pub fn valid_token(token: &str) -> bool {
	(16..=256).contains(&token.len())
		&& token
			.bytes()
			.all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

#[cfg(desktop)]
async fn keychain<T: Send + 'static>(
	work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
	let (sender, receiver) = tokio::sync::oneshot::channel();

	std::thread::spawn(move || {
		let _ = sender.send(work());
	});

	receiver
		.await
		.map_err(|_| "The system keychain did not answer".to_string())?
}

#[cfg(desktop)]
fn entry(origin: &str) -> Result<keyring::Entry, String> {
	keyring::Entry::new(KEYCHAIN_SERVICE, origin).map_err(|error| error.to_string())
}

#[cfg(desktop)]
#[tauri::command]
pub async fn session_token(server: String) -> Result<Option<String>, String> {
	let origin = server_origin(&server)?;

	keychain(move || match entry(&origin)?.get_password() {
		Ok(token) if valid_token(&token) => Ok(Some(token)),
		Ok(_) | Err(keyring::Error::NoEntry) => Ok(None),
		Err(error) => Err(error.to_string()),
	})
	.await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn set_session_token(server: String, token: String) -> Result<(), String> {
	let origin = server_origin(&server)?;

	if !valid_token(&token) {
		return Err("The session token is invalid".to_string());
	}

	keychain(move || {
		entry(&origin)?
			.set_password(&token)
			.map_err(|error| error.to_string())
	})
	.await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn clear_session_token(server: String) -> Result<(), String> {
	let origin = server_origin(&server)?;

	keychain(move || match entry(&origin)?.delete_credential() {
		Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
		Err(error) => Err(error.to_string()),
	})
	.await
}

#[cfg(mobile)]
#[tauri::command]
pub async fn session_token<R: tauri::Runtime>(
	app: tauri::AppHandle<R>,
	server: String,
) -> Result<Option<String>, String> {
	let server = server_origin(&server)?;
	let result = tauri::async_runtime::spawn_blocking(move || {
		crate::mobile::call(
			&app,
			"sessionToken",
			serde_json::json!({ "server": server }),
		)
	})
	.await
	.map_err(|error| error.to_string())??;
	Ok(
		result
			.get("token")
			.and_then(serde_json::Value::as_str)
			.filter(|token| valid_token(token))
			.map(str::to_string),
	)
}

#[cfg(mobile)]
#[tauri::command]
pub async fn set_session_token<R: tauri::Runtime>(
	app: tauri::AppHandle<R>,
	server: String,
	token: String,
) -> Result<(), String> {
	let server = server_origin(&server)?;
	if !valid_token(&token) {
		return Err("The session token is invalid".to_string());
	}
	tauri::async_runtime::spawn_blocking(move || {
		crate::mobile::call(
			&app,
			"setSessionToken",
			serde_json::json!({ "server": server, "token": token }),
		)
		.map(|_| ())
	})
	.await
	.map_err(|error| error.to_string())?
}

#[cfg(mobile)]
#[tauri::command]
pub async fn clear_session_token<R: tauri::Runtime>(
	app: tauri::AppHandle<R>,
	server: String,
) -> Result<(), String> {
	let server = server_origin(&server)?;
	tauri::async_runtime::spawn_blocking(move || {
		crate::mobile::call(
			&app,
			"clearSessionToken",
			serde_json::json!({ "server": server }),
		)
		.map(|_| ())
	})
	.await
	.map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn keys_sessions_by_server_origin() {
		assert_eq!(
			server_origin("https://mail.example.com/inbox?x=1").unwrap(),
			"https://mail.example.com"
		);
		assert_eq!(
			server_origin("http://localhost:3000").unwrap(),
			"http://localhost:3000"
		);

		for invalid in [
			"mail.example.com",
			"ftp://example.com",
			"https://user:pass@example.com",
			"tauri://localhost",
		] {
			assert!(server_origin(invalid).is_err(), "{invalid}");
		}
	}

	#[test]
	fn accepts_only_server_session_tokens() {
		assert!(valid_token("abcdefghijklmnopqrstuvwxyz0123456789-_AB"));
		assert!(!valid_token("short"));
		assert!(!valid_token("has spaces in the token value"));
		assert!(!valid_token(&"a".repeat(257)));
	}
}
