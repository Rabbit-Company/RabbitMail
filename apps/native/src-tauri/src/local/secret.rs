use super::account::valid_id;
use tauri::{AppHandle, Runtime};

#[cfg(desktop)]
const KEYCHAIN_SERVICE: &str = "com.rabbitcompany.rabbitmail.account";

const KINDS: [&str; 5] = ["imap", "smtp", "refresh", "cache", "dav"];

fn name(id: &str, kind: &str) -> Result<String, String> {
	if !valid_id(id) || !KINDS.contains(&kind) {
		return Err("The account identifier is invalid".to_string());
	}
	Ok(format!("{id}:{kind}"))
}

#[cfg(desktop)]
async fn blocking<T: Send + 'static>(
	work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
	tauri::async_runtime::spawn_blocking(work)
		.await
		.map_err(|_| "The system keychain did not answer".to_string())?
}

#[cfg(desktop)]
pub async fn get<R: Runtime>(
	_app: &AppHandle<R>,
	id: &str,
	kind: &str,
) -> Result<Option<String>, String> {
	let key = name(id, kind)?;
	blocking(move || {
		let entry = keyring::Entry::new(KEYCHAIN_SERVICE, &key).map_err(|error| error.to_string())?;
		match entry.get_password() {
			Ok(value) => Ok(Some(value)),
			Err(keyring::Error::NoEntry) => Ok(None),
			Err(error) => Err(error.to_string()),
		}
	})
	.await
}

#[cfg(desktop)]
pub async fn set<R: Runtime>(
	_app: &AppHandle<R>,
	id: &str,
	kind: &str,
	value: &str,
) -> Result<(), String> {
	let key = name(id, kind)?;
	let value = value.to_string();
	blocking(move || {
		keyring::Entry::new(KEYCHAIN_SERVICE, &key)
			.and_then(|entry| entry.set_password(&value))
			.map_err(|error| error.to_string())
	})
	.await
}

#[cfg(desktop)]
pub async fn clear<R: Runtime>(_app: &AppHandle<R>, id: &str, kind: &str) -> Result<(), String> {
	let key = name(id, kind)?;
	blocking(move || {
		let entry = keyring::Entry::new(KEYCHAIN_SERVICE, &key).map_err(|error| error.to_string())?;
		match entry.delete_credential() {
			Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
			Err(error) => Err(error.to_string()),
		}
	})
	.await
}

#[cfg(mobile)]
fn android_key(key: &str) -> String {
	format!("account:{key}")
}

#[cfg(mobile)]
pub async fn get<R: Runtime>(
	app: &AppHandle<R>,
	id: &str,
	kind: &str,
) -> Result<Option<String>, String> {
	let key = android_key(&name(id, kind)?);
	let app = app.clone();
	let result = tauri::async_runtime::spawn_blocking(move || {
		crate::mobile::call(&app, "sessionToken", serde_json::json!({ "server": key }))
	})
	.await
	.map_err(|error| error.to_string())??;
	Ok(
		result
			.get("token")
			.and_then(serde_json::Value::as_str)
			.map(str::to_string),
	)
}

#[cfg(mobile)]
pub async fn set<R: Runtime>(
	app: &AppHandle<R>,
	id: &str,
	kind: &str,
	value: &str,
) -> Result<(), String> {
	let key = android_key(&name(id, kind)?);
	let value = value.to_string();
	let app = app.clone();
	tauri::async_runtime::spawn_blocking(move || {
		crate::mobile::call(
			&app,
			"setSessionToken",
			serde_json::json!({ "server": key, "token": value }),
		)
		.map(|_| ())
	})
	.await
	.map_err(|error| error.to_string())?
}

#[cfg(mobile)]
pub async fn clear<R: Runtime>(app: &AppHandle<R>, id: &str, kind: &str) -> Result<(), String> {
	let key = android_key(&name(id, kind)?);
	let app = app.clone();
	tauri::async_runtime::spawn_blocking(move || {
		crate::mobile::call(
			&app,
			"clearSessionToken",
			serde_json::json!({ "server": key }),
		)
		.map(|_| ())
	})
	.await
	.map_err(|error| error.to_string())?
}

pub async fn forget<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<(), String> {
	for kind in KINDS {
		clear(app, id, kind).await?;
	}
	Ok(())
}

pub async fn cache_key<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<String, String> {
	use base64::Engine;
	if let Some(existing) = get(app, id, "cache").await? {
		return Ok(existing);
	}
	let mut bytes = [0u8; 32];
	getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
	let key = base64::engine::general_purpose::STANDARD.encode(bytes);
	set(app, id, "cache", &key).await?;
	Ok(key)
}
