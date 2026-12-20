use serde::Serialize;
use tauri::AppHandle;
use tauri::ipc::Channel;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundUpdate {
	version: String,
	current: String,
	notes: Option<String>,
	installable: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
	downloaded: u64,
	total: Option<u64>,
}

fn has_environment(name: &str) -> bool {
	std::env::var_os(name).is_some_and(|value| !value.is_empty())
}

fn package_managed() -> bool {
	has_environment("FLATPAK_ID") || has_environment("SNAP")
}

#[cfg(all(feature = "updater", desktop))]
fn installable() -> bool {
	!cfg!(target_os = "linux") || has_environment("APPIMAGE")
}

fn supported() -> bool {
	cfg!(all(feature = "updater", desktop)) && !cfg!(debug_assertions) && !package_managed()
}

#[tauri::command]
pub fn update_supported() -> bool {
	supported()
}

#[cfg(all(feature = "updater", desktop))]
#[derive(Default)]
pub struct Pending(std::sync::Mutex<Option<tauri_plugin_updater::Update>>);

#[cfg(all(feature = "updater", desktop))]
#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<Option<FoundUpdate>, String> {
	use tauri::Manager;
	use tauri_plugin_updater::UpdaterExt;

	if !supported() {
		return Err("This copy does not use RabbitMail desktop updates".to_string());
	}

	let update = app
		.updater()
		.map_err(|error| error.to_string())?
		.check()
		.await
		.map_err(|error| error.to_string())?;
	let found = update.as_ref().map(|update| FoundUpdate {
		version: update.version.clone(),
		current: update.current_version.clone(),
		notes: update.body.clone().filter(|notes| !notes.trim().is_empty()),
		installable: installable(),
	});
	*app
		.state::<Pending>()
		.0
		.lock()
		.map_err(|_| "Update state is unavailable")? = update;
	Ok(found)
}

#[cfg(all(feature = "updater", desktop))]
#[tauri::command]
pub async fn update_install(app: AppHandle, progress: Channel<Progress>) -> Result<(), String> {
	use tauri::Manager;

	if !supported() || !installable() {
		return Err("This installation uses its package manager for updates".to_string());
	}

	let update = app
		.state::<Pending>()
		.0
		.lock()
		.map_err(|_| "Update state is unavailable")?
		.clone()
		.ok_or("Check for updates first")?;

	let mut downloaded = 0u64;
	update
		.download_and_install(
			|chunk, total| {
				downloaded += chunk as u64;
				let _ = progress.send(Progress { downloaded, total });
			},
			|| {},
		)
		.await
		.map_err(|error| error.to_string())?;

	app.restart()
}

#[cfg(not(all(feature = "updater", desktop)))]
#[tauri::command]
pub async fn update_check(_app: AppHandle) -> Result<Option<FoundUpdate>, String> {
	Err("This copy does not use RabbitMail desktop updates".to_string())
}

#[cfg(not(all(feature = "updater", desktop)))]
#[tauri::command]
pub async fn update_install(_app: AppHandle, _progress: Channel<Progress>) -> Result<(), String> {
	Err("This copy does not use RabbitMail desktop updates".to_string())
}
