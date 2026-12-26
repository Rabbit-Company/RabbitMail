#[cfg(target_os = "android")]
use serde_json::{Value, json};
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Runtime};

#[cfg(target_os = "android")]
pub struct Native<R: Runtime>(pub tauri::plugin::PluginHandle<R>);

pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
	Builder::new("rabbitmail-native")
		.setup(|_app, _api| {
			#[cfg(target_os = "android")]
			{
				use tauri::Manager;
				let handle =
					_api.register_android_plugin("com.rabbitcompany.rabbitmail", "RabbitMailPlugin")?;
				_app.manage(Native(handle));
			}
			Ok(())
		})
		.build()
}

#[cfg(target_os = "android")]
pub fn call<R: Runtime>(
	app: &AppHandle<R>,
	command: &str,
	payload: Value,
) -> Result<Value, String> {
	use tauri::Manager;
	app
		.state::<Native<R>>()
		.0
		.run_mobile_plugin::<Value>(command, payload)
		.map_err(|error| match error {
			tauri::plugin::mobile::PluginInvokeError::InvokeRejected(rejected) => rejected
				.message
				.unwrap_or_else(|| "The Android request failed".to_string()),
			other => other.to_string(),
		})
}

#[cfg(all(mobile, not(target_os = "android")))]
pub fn call<R: Runtime>(
	_app: &AppHandle<R>,
	_command: &str,
	_payload: serde_json::Value,
) -> Result<serde_json::Value, String> {
	Err("Only available on Android".to_string())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn android_save_file<R: Runtime>(
	app: AppHandle<R>,
	name: String,
	mime_type: String,
	base64: String,
) -> Result<bool, String> {
	let saved = tauri::async_runtime::spawn_blocking(move || {
		call(
			&app,
			"saveFile",
			json!({ "name": name, "mimeType": mime_type, "base64": base64 }),
		)
	})
	.await
	.map_err(|error| error.to_string())??;
	Ok(saved.get("saved").and_then(Value::as_bool).unwrap_or(false))
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn android_save_file<R: Runtime>(
	_app: AppHandle<R>,
	_name: String,
	_mime_type: String,
	_base64: String,
) -> Result<bool, String> {
	Err("Only available on Android".to_string())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub fn android_bars<R: Runtime>(
	app: AppHandle<R>,
	dark: bool,
	color: String,
) -> Result<(), String> {
	if color.len() != 7
		|| !color.starts_with('#')
		|| !color[1..].bytes().all(|byte| byte.is_ascii_hexdigit())
	{
		return Err("Invalid Android system bar color".to_string());
	}
	call(&app, "setBars", json!({ "dark": dark, "color": color })).map(|_| ())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn android_bars<R: Runtime>(
	_app: AppHandle<R>,
	_dark: bool,
	_color: String,
) -> Result<(), String> {
	Err("Only available on Android".to_string())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub fn android_move_to_back<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
	call(&app, "moveToBack", json!({})).map(|_| ())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn android_move_to_back<R: Runtime>(_app: AppHandle<R>) -> Result<(), String> {
	Err("Only available on Android".to_string())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn android_push_register<R: Runtime>(
	app: AppHandle<R>,
	vapid: String,
) -> Result<(), String> {
	if vapid.len() != 87
		|| !vapid
			.bytes()
			.all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
	{
		return Err("The server push key is invalid".to_string());
	}
	tauri::async_runtime::spawn_blocking(move || {
		call(&app, "pushRegister", json!({ "vapid": vapid }))
	})
	.await
	.map_err(|error| error.to_string())?
	.map(|_| ())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn android_push_register<R: Runtime>(
	_app: AppHandle<R>,
	_vapid: String,
) -> Result<(), String> {
	Err("Only available on Android".to_string())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub fn android_push_status<R: Runtime>(app: AppHandle<R>) -> Result<serde_json::Value, String> {
	call(&app, "pushStatus", json!({}))
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn android_push_status<R: Runtime>(_app: AppHandle<R>) -> Result<serde_json::Value, String> {
	Err("Only available on Android".to_string())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub fn android_push_unregister<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
	call(&app, "pushUnregister", json!({})).map(|_| ())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn android_push_unregister<R: Runtime>(_app: AppHandle<R>) -> Result<(), String> {
	Err("Only available on Android".to_string())
}

#[cfg(target_os = "android")]
fn badge_mailbox(value: &str) -> bool {
	!value.is_empty() && value.len() <= 320 && !value.chars().any(char::is_control)
}

#[cfg(target_os = "android")]
#[tauri::command]
pub fn android_badge<R: Runtime>(
	app: AppHandle<R>,
	counts: std::collections::HashMap<String, u32>,
	seen: Option<String>,
	clear_all: bool,
) -> Result<(), String> {
	if counts.len() > 50
		|| !counts.keys().all(|mailbox| badge_mailbox(mailbox))
		|| seen
			.as_deref()
			.is_some_and(|mailbox| !badge_mailbox(mailbox))
	{
		return Err("The unread counts are invalid".to_string());
	}
	let counts: serde_json::Map<String, Value> = counts
		.into_iter()
		.map(|(mailbox, count)| (mailbox, json!(count.min(999_999))))
		.collect();
	call(
		&app,
		"setBadge",
		json!({ "counts": Value::Object(counts).to_string(), "seen": seen, "clearAll": clear_all }),
	)
	.map(|_| ())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn android_badge<R: Runtime>(
	_app: AppHandle<R>,
	_counts: std::collections::HashMap<String, u32>,
	_seen: Option<String>,
	_clear_all: bool,
) -> Result<(), String> {
	Err("Only available on Android".to_string())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub fn android_opened_mailbox<R: Runtime>(app: AppHandle<R>) -> Result<Option<String>, String> {
	Ok(
		call(&app, "openedMailbox", json!({}))?
			.get("mailbox")
			.and_then(Value::as_str)
			.map(str::to_string),
	)
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn android_opened_mailbox<R: Runtime>(_app: AppHandle<R>) -> Result<Option<String>, String> {
	Err("Only available on Android".to_string())
}
