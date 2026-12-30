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

pub fn session_key(server: &str, slot: Option<&str>) -> Result<String, String> {
	let origin = server_origin(server)?;

	match slot.filter(|slot| !slot.is_empty()) {
		None => Ok(origin),
		Some(slot)
			if (8..=32).contains(&slot.len())
				&& slot
					.bytes()
					.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit()) =>
		{
			Ok(format!("{origin}#{slot}"))
		}
		Some(_) => Err("The mailbox slot is invalid".to_string()),
	}
}

pub fn valid_token(token: &str) -> bool {
	(16..=256).contains(&token.len())
		&& token
			.bytes()
			.all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

pub fn unlock_name(server: &str, slot: Option<&str>) -> Result<String, String> {
	Ok(format!("{}|openpgp", session_key(server, slot)?))
}

pub fn offline_name(server: &str, slot: Option<&str>) -> Result<String, String> {
	Ok(format!("{}|offline", session_key(server, slot)?))
}

pub fn valid_unlock_key(key: &str) -> bool {
	key.len() == 43
		&& key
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
pub async fn session_token(server: String, slot: Option<String>) -> Result<Option<String>, String> {
	let key = session_key(&server, slot.as_deref())?;

	keychain(move || match entry(&key)?.get_password() {
		Ok(token) if valid_token(&token) => Ok(Some(token)),
		Ok(_) | Err(keyring::Error::NoEntry) => Ok(None),
		Err(error) => Err(error.to_string()),
	})
	.await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn set_session_token(
	server: String,
	slot: Option<String>,
	token: String,
) -> Result<(), String> {
	let key = session_key(&server, slot.as_deref())?;

	if !valid_token(&token) {
		return Err("The session token is invalid".to_string());
	}

	keychain(move || {
		entry(&key)?
			.set_password(&token)
			.map_err(|error| error.to_string())
	})
	.await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn clear_session_token(server: String, slot: Option<String>) -> Result<(), String> {
	let key = session_key(&server, slot.as_deref())?;

	keychain(move || match entry(&key)?.delete_credential() {
		Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
		Err(error) => Err(error.to_string()),
	})
	.await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn openpgp_unlock_key(
	server: String,
	slot: Option<String>,
) -> Result<Option<String>, String> {
	let key = unlock_name(&server, slot.as_deref())?;

	keychain(move || match entry(&key)?.get_password() {
		Ok(value) if valid_unlock_key(&value) => Ok(Some(value)),
		Ok(_) | Err(keyring::Error::NoEntry) => Ok(None),
		Err(error) => Err(error.to_string()),
	})
	.await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn set_openpgp_unlock_key(
	server: String,
	slot: Option<String>,
	key: String,
) -> Result<(), String> {
	let name = unlock_name(&server, slot.as_deref())?;

	if !valid_unlock_key(&key) {
		return Err("The key is invalid".to_string());
	}

	keychain(move || {
		entry(&name)?
			.set_password(&key)
			.map_err(|error| error.to_string())
	})
	.await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn clear_openpgp_unlock_key(server: String, slot: Option<String>) -> Result<(), String> {
	let name = unlock_name(&server, slot.as_deref())?;

	keychain(move || match entry(&name)?.delete_credential() {
		Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
		Err(error) => Err(error.to_string()),
	})
	.await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn offline_key(server: String, slot: Option<String>) -> Result<Option<String>, String> {
	let name = offline_name(&server, slot.as_deref())?;

	keychain(move || match entry(&name)?.get_password() {
		Ok(value) if valid_unlock_key(&value) => Ok(Some(value)),
		Ok(_) | Err(keyring::Error::NoEntry) => Ok(None),
		Err(error) => Err(error.to_string()),
	})
	.await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn set_offline_key(
	server: String,
	slot: Option<String>,
	key: String,
) -> Result<(), String> {
	let name = offline_name(&server, slot.as_deref())?;

	if !valid_unlock_key(&key) {
		return Err("The key is invalid".to_string());
	}

	keychain(move || {
		entry(&name)?
			.set_password(&key)
			.map_err(|error| error.to_string())
	})
	.await
}

#[cfg(desktop)]
#[tauri::command]
pub async fn clear_offline_key(server: String, slot: Option<String>) -> Result<(), String> {
	let name = offline_name(&server, slot.as_deref())?;

	keychain(move || match entry(&name)?.delete_credential() {
		Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
		Err(error) => Err(error.to_string()),
	})
	.await
}

#[cfg(mobile)]
#[tauri::command]
pub async fn offline_key<R: tauri::Runtime>(
	app: tauri::AppHandle<R>,
	server: String,
	slot: Option<String>,
) -> Result<Option<String>, String> {
	let name = offline_name(&server, slot.as_deref())?;
	let result = tauri::async_runtime::spawn_blocking(move || {
		crate::mobile::call(&app, "sessionToken", serde_json::json!({ "server": name }))
	})
	.await
	.map_err(|error| error.to_string())??;
	Ok(
		result
			.get("token")
			.and_then(serde_json::Value::as_str)
			.filter(|key| valid_unlock_key(key))
			.map(str::to_string),
	)
}

#[cfg(mobile)]
#[tauri::command]
pub async fn set_offline_key<R: tauri::Runtime>(
	app: tauri::AppHandle<R>,
	server: String,
	slot: Option<String>,
	key: String,
) -> Result<(), String> {
	let name = offline_name(&server, slot.as_deref())?;
	if !valid_unlock_key(&key) {
		return Err("The key is invalid".to_string());
	}
	tauri::async_runtime::spawn_blocking(move || {
		crate::mobile::call(
			&app,
			"setSessionToken",
			serde_json::json!({ "server": name, "token": key }),
		)
		.map(|_| ())
	})
	.await
	.map_err(|error| error.to_string())?
}

#[cfg(mobile)]
#[tauri::command]
pub async fn clear_offline_key<R: tauri::Runtime>(
	app: tauri::AppHandle<R>,
	server: String,
	slot: Option<String>,
) -> Result<(), String> {
	let name = offline_name(&server, slot.as_deref())?;
	tauri::async_runtime::spawn_blocking(move || {
		crate::mobile::call(
			&app,
			"clearSessionToken",
			serde_json::json!({ "server": name }),
		)
		.map(|_| ())
	})
	.await
	.map_err(|error| error.to_string())?
}

#[cfg(mobile)]
#[tauri::command]
pub async fn openpgp_unlock_key<R: tauri::Runtime>(
	app: tauri::AppHandle<R>,
	server: String,
	slot: Option<String>,
) -> Result<Option<String>, String> {
	let name = unlock_name(&server, slot.as_deref())?;
	let result = tauri::async_runtime::spawn_blocking(move || {
		crate::mobile::call(&app, "sessionToken", serde_json::json!({ "server": name }))
	})
	.await
	.map_err(|error| error.to_string())??;
	Ok(
		result
			.get("token")
			.and_then(serde_json::Value::as_str)
			.filter(|key| valid_unlock_key(key))
			.map(str::to_string),
	)
}

#[cfg(mobile)]
#[tauri::command]
pub async fn set_openpgp_unlock_key<R: tauri::Runtime>(
	app: tauri::AppHandle<R>,
	server: String,
	slot: Option<String>,
	key: String,
) -> Result<(), String> {
	let name = unlock_name(&server, slot.as_deref())?;
	if !valid_unlock_key(&key) {
		return Err("The key is invalid".to_string());
	}
	tauri::async_runtime::spawn_blocking(move || {
		crate::mobile::call(
			&app,
			"setSessionToken",
			serde_json::json!({ "server": name, "token": key }),
		)
		.map(|_| ())
	})
	.await
	.map_err(|error| error.to_string())?
}

#[cfg(mobile)]
#[tauri::command]
pub async fn clear_openpgp_unlock_key<R: tauri::Runtime>(
	app: tauri::AppHandle<R>,
	server: String,
	slot: Option<String>,
) -> Result<(), String> {
	let name = unlock_name(&server, slot.as_deref())?;
	tauri::async_runtime::spawn_blocking(move || {
		crate::mobile::call(
			&app,
			"clearSessionToken",
			serde_json::json!({ "server": name }),
		)
		.map(|_| ())
	})
	.await
	.map_err(|error| error.to_string())?
}

#[cfg(mobile)]
#[tauri::command]
pub async fn session_token<R: tauri::Runtime>(
	app: tauri::AppHandle<R>,
	server: String,
	slot: Option<String>,
) -> Result<Option<String>, String> {
	let server = session_key(&server, slot.as_deref())?;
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
	slot: Option<String>,
	token: String,
) -> Result<(), String> {
	let server = session_key(&server, slot.as_deref())?;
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
	slot: Option<String>,
) -> Result<(), String> {
	let server = session_key(&server, slot.as_deref())?;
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
	fn keys_extra_mailboxes_by_slot() {
		assert_eq!(
			session_key("https://mail.example.com/", None).unwrap(),
			"https://mail.example.com"
		);
		assert_eq!(
			session_key("https://mail.example.com/", Some("")).unwrap(),
			"https://mail.example.com"
		);
		assert_eq!(
			session_key("https://mail.example.com/", Some("k3x9q2m7a1")).unwrap(),
			"https://mail.example.com#k3x9q2m7a1"
		);

		for invalid in ["short", "UPPERCASE1", "has-dash12", &"a".repeat(33)] {
			assert!(
				session_key("https://mail.example.com", Some(invalid)).is_err(),
				"{invalid}"
			);
		}
	}

	#[test]
	fn keeps_the_openpgp_unlock_key_next_to_the_session() {
		assert_eq!(
			unlock_name("https://mail.example.com/", None).unwrap(),
			"https://mail.example.com|openpgp"
		);
		assert_eq!(
			unlock_name("https://mail.example.com/", Some("k3x9q2m7a1")).unwrap(),
			"https://mail.example.com#k3x9q2m7a1|openpgp"
		);
		assert!(unlock_name("mail.example.com", None).is_err());
		assert_eq!(
			offline_name("https://mail.example.com/", Some("k3x9q2m7a1")).unwrap(),
			"https://mail.example.com#k3x9q2m7a1|offline"
		);
		assert!(offline_name("mail.example.com", None).is_err());
		assert!(valid_unlock_key(&"aB3-_".repeat(9)[..43]));
		assert!(!valid_unlock_key(&"a".repeat(42)));
		assert!(!valid_unlock_key(&"a".repeat(44)));
		assert!(!valid_unlock_key(&format!("{}=", "a".repeat(42))));
	}

	#[test]
	fn accepts_only_server_session_tokens() {
		assert!(valid_token("abcdefghijklmnopqrstuvwxyz0123456789-_AB"));
		assert!(!valid_token("short"));
		assert!(!valid_token("has spaces in the token value"));
		assert!(!valid_token(&"a".repeat(257)));
	}
}
