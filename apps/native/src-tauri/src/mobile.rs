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
