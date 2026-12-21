use serde::Serialize;
#[cfg(mobile)]
use tauri::{AppHandle, Runtime};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundSettings {
	tray: bool,
	close_to_tray: bool,
	start_at_login: bool,
}

#[cfg(desktop)]
mod desktop {
	use super::BackgroundSettings;
	use std::sync::atomic::{AtomicBool, Ordering};
	use tauri::menu::{Menu, MenuItem};
	use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
	use tauri::{AppHandle, Manager, Runtime, State, Window, WindowEvent};
	use tauri_plugin_autostart::ManagerExt;

	pub const HIDDEN_ARGUMENT: &str = "--hidden";

	pub struct Background {
		tray: AtomicBool,
		close_to_tray: AtomicBool,
	}

	impl Default for Background {
		fn default() -> Self {
			Self {
				tray: AtomicBool::new(false),
				close_to_tray: AtomicBool::new(true),
			}
		}
	}

	#[cfg(target_os = "linux")]
	fn tray_available() -> bool {
		[
			"libayatana-appindicator3.so.1",
			"libappindicator3.so.1",
			"libayatana-appindicator3.so",
			"libappindicator3.so",
		]
		.iter()
		.any(|name| unsafe { libloading::Library::new(*name) }.is_ok())
	}

	#[cfg(not(target_os = "linux"))]
	fn tray_available() -> bool {
		true
	}

	pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
		if let Some(window) = app.get_webview_window("main") {
			let _ = window.unminimize();
			let _ = window.show();
			let _ = window.set_focus();
		}
	}

	pub fn setup<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
		if !tray_available() {
			return Ok(());
		}

		let open = MenuItem::with_id(app, "open", "Open RabbitMail", true, None::<&str>)?;
		let quit = MenuItem::with_id(app, "quit", "Quit RabbitMail", true, None::<&str>)?;
		let menu = Menu::with_items(app, &[&open, &quit])?;
		let mut tray = TrayIconBuilder::with_id("main")
			.tooltip("RabbitMail")
			.menu(&menu)
			.show_menu_on_left_click(false)
			.on_menu_event(|app, event| match event.id().as_ref() {
				"open" => show_main(app),
				"quit" => app.exit(0),
				_ => {}
			})
			.on_tray_icon_event(|tray, event| {
				if let TrayIconEvent::Click {
					button: MouseButton::Left,
					button_state: MouseButtonState::Up,
					..
				} = event
				{
					show_main(tray.app_handle());
				}
			});

		if let Some(icon) = app.default_window_icon() {
			tray = tray.icon(icon.clone());
		}

		tray.build(app)?;
		app
			.state::<Background>()
			.tray
			.store(true, Ordering::Relaxed);

		if std::env::args().any(|argument| argument == HIDDEN_ARGUMENT)
			&& let Some(window) = app.get_webview_window("main")
		{
			let _ = window.hide();
		}

		Ok(())
	}

	pub fn window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
		if let WindowEvent::CloseRequested { api, .. } = event {
			let background = window.state::<Background>();

			if background.tray.load(Ordering::Relaxed) && background.close_to_tray.load(Ordering::Relaxed)
			{
				api.prevent_close();
				let _ = window.hide();
			}
		}
	}

	#[tauri::command]
	pub fn background_settings<R: Runtime>(
		app: AppHandle<R>,
		background: State<'_, Background>,
	) -> BackgroundSettings {
		BackgroundSettings {
			tray: background.tray.load(Ordering::Relaxed),
			close_to_tray: background.close_to_tray.load(Ordering::Relaxed),
			start_at_login: app.autolaunch().is_enabled().unwrap_or(false),
		}
	}

	#[tauri::command]
	pub fn set_close_to_tray(background: State<'_, Background>, enabled: bool) {
		background.close_to_tray.store(enabled, Ordering::Relaxed);
	}

	#[tauri::command]
	pub fn set_start_at_login<R: Runtime>(app: AppHandle<R>, enabled: bool) -> Result<(), String> {
		let launcher = app.autolaunch();
		if enabled {
			launcher.enable()
		} else {
			launcher.disable()
		}
		.map_err(|error| error.to_string())
	}
}

#[cfg(desktop)]
pub use desktop::*;

#[cfg(mobile)]
#[tauri::command]
pub fn background_settings<R: Runtime>(_app: AppHandle<R>) -> BackgroundSettings {
	BackgroundSettings {
		tray: false,
		close_to_tray: false,
		start_at_login: false,
	}
}

#[cfg(mobile)]
#[tauri::command]
pub fn set_close_to_tray(_enabled: bool) {}

#[cfg(mobile)]
#[tauri::command]
pub fn set_start_at_login<R: Runtime>(_app: AppHandle<R>, _enabled: bool) -> Result<(), String> {
	Err("Only available on desktop".to_string())
}
