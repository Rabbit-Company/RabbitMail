use std::sync::{Arc, Mutex};
use tauri::plugin::{Builder as PluginBuilder, TauriPlugin};
use tauri::{AppHandle, Manager, Runtime, State};
use tauri_plugin_opener::OpenerExt;
use url::Url;

mod local;
mod mobile;
mod session;
mod tray;
mod updater;

#[derive(Default)]
struct TurnstileNavigation(Arc<Mutex<Option<Url>>>);

fn is_turnstile_navigation(url: &Url, page: &Url) -> bool {
	url == page
		|| (url.scheme() == "https"
			&& url.host_str() == Some("challenges.cloudflare.com")
			&& url.port().is_none()
			&& url.username().is_empty()
			&& url.password().is_none())
}

#[tauri::command]
fn begin_turnstile_navigation<R: Runtime>(
	app: AppHandle<R>,
	navigation: State<'_, TurnstileNavigation>,
	page: String,
) -> Result<(), String> {
	let current = app
		.get_webview_window("main")
		.ok_or("The app window is unavailable")?
		.url()
		.map_err(|error| error.to_string())?;
	if !app_page(&current) {
		return Err("The app page is unavailable".to_string());
	}

	let url = Url::parse(&page).map_err(|_| "The check page address is invalid".to_string())?;
	let local =
		url.scheme() == "http" && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "::1"));
	if !(url.scheme() == "https" || local)
		|| url.path() != "/turnstile"
		|| url.host_str().is_none()
		|| !url.username().is_empty()
		|| url.password().is_some()
		|| url.fragment().is_some()
	{
		return Err("The check page address is invalid".to_string());
	}

	*navigation
		.0
		.lock()
		.map_err(|_| "The check state is unavailable")? = Some(url);
	Ok(())
}

#[tauri::command]
fn end_turnstile_navigation(navigation: State<'_, TurnstileNavigation>) {
	if let Ok(mut page) = navigation.0.lock() {
		*page = None;
	}
}

pub fn external_url(value: &str) -> Result<Url, String> {
	let url = Url::parse(value).map_err(|_| "The link is invalid".to_string())?;

	match url.scheme() {
		"https" | "http" => {
			if url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() {
				return Err("The link is invalid".to_string());
			}
		}
		"mailto" => {}
		_ => return Err("Only web and mail links can be opened".to_string()),
	}

	Ok(url)
}

fn app_page(url: &Url) -> bool {
	match url.scheme() {
		"tauri" => url.host_str() == Some("localhost"),
		"http" | "https" => {
			url.host_str() == Some("tauri.localhost")
				|| (cfg!(debug_assertions)
					&& url.host_str() == Some("localhost")
					&& url.port() == Some(3001))
		}
		"about" => matches!(url.path(), "blank" | "srcdoc"),
		_ => false,
	}
}

fn navigation_guard<R: Runtime>(turnstile: Arc<Mutex<Option<Url>>>) -> TauriPlugin<R> {
	PluginBuilder::new("navigation-guard")
		.on_navigation(move |webview, url| {
			if app_page(url) {
				return true;
			}

			// WebKit reports iframe navigations here as well as main-window navigations.
			if turnstile
				.lock()
				.ok()
				.and_then(|page| page.as_ref().map(|page| is_turnstile_navigation(url, page)))
				.unwrap_or(false)
			{
				return true;
			}

			if let Ok(external) = external_url(url.as_str()) {
				let _ = webview
					.app_handle()
					.opener()
					.open_url(external.as_str(), None::<&str>);
			}

			false
		})
		.build()
}

#[tauri::command]
fn open_url<R: Runtime>(app: AppHandle<R>, url: String) -> Result<(), String> {
	let url = external_url(&url)?;
	app
		.opener()
		.open_url(url.as_str(), None::<&str>)
		.map_err(|error| error.to_string())
}

#[cfg(any(desktop, test))]
fn notification_text(value: &str, limit: usize) -> String {
	value
		.chars()
		.map(|character| {
			if character.is_control() {
				' '
			} else {
				character
			}
		})
		.take(limit)
		.collect::<String>()
		.trim()
		.to_string()
}

#[cfg(desktop)]
#[tauri::command]
fn show_notification<R: Runtime>(
	app: AppHandle<R>,
	title: String,
	body: String,
) -> Result<(), String> {
	use tauri_plugin_notification::NotificationExt;
	app
		.notification()
		.builder()
		.title(notification_text(&title, 120))
		.body(notification_text(&body, 300))
		.show()
		.map_err(|error| error.to_string())
}

#[cfg(mobile)]
#[tauri::command]
fn show_notification<R: Runtime>(
	_app: AppHandle<R>,
	_title: String,
	_body: String,
) -> Result<(), String> {
	Err("Only available on desktop".to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
	let turnstile = TurnstileNavigation::default();
	let builder = tauri::Builder::default();
	#[cfg(desktop)]
	let builder = builder
		.plugin(tauri_plugin_single_instance::init(
			|app, _arguments, _directory| tray::show_main(app),
		))
		.plugin(tauri_plugin_notification::init())
		.plugin(tauri_plugin_autostart::init(
			tauri_plugin_autostart::MacosLauncher::LaunchAgent,
			Some(vec![tray::HIDDEN_ARGUMENT]),
		))
		.manage(tray::Background::default())
		.setup(|app| Ok(tray::setup(app)?))
		.on_window_event(tray::window_event);
	let builder = builder.plugin(mobile::plugin());
	#[cfg(all(feature = "updater", desktop))]
	let builder = builder
		.plugin(tauri_plugin_updater::Builder::new().build())
		.manage(updater::Pending::default());
	builder
		.manage(TurnstileNavigation(turnstile.0.clone()))
		.manage(local::LocalMail::default())
		.plugin(tauri_plugin_opener::init())
		.plugin(navigation_guard(turnstile.0))
		.invoke_handler(tauri::generate_handler![
			open_url,
			begin_turnstile_navigation,
			end_turnstile_navigation,
			session::session_token,
			session::set_session_token,
			session::clear_session_token,
			session::openpgp_unlock_key,
			session::set_openpgp_unlock_key,
			session::clear_openpgp_unlock_key,
			session::offline_key,
			session::set_offline_key,
			session::clear_offline_key,
			mobile::android_save_file,
			mobile::android_bars,
			mobile::android_move_to_back,
			mobile::android_push_register,
			mobile::android_push_status,
			mobile::android_push_unregister,
			mobile::android_opened_mailbox,
			mobile::android_badge,
			show_notification,
			tray::background_settings,
			tray::set_close_to_tray,
			tray::set_start_at_login,
			updater::update_supported,
			updater::update_check,
			updater::update_install,
			local::local_account_save,
			local::local_account_config,
			local::local_account_remove,
			local::local_cache_key,
			local::local_discover,
			local::local_oauth_providers,
			local::local_oauth_sign_in,
			local::local_folders,
			local::local_folder_status,
			local::local_folder_counts,
			local::local_folder_uids,
			local::local_fetch_summaries,
			local::local_fetch_flags,
			local::local_fetch_message,
			local::local_store_flags,
			local::local_move,
			local::local_delete,
			local::local_append,
			local::local_search,
			local::local_create_folder,
			local::local_send,
			local::local_watch,
			local::local_unwatch,
			local::local_unsubscribe,
			local::local_openpgp_lookup,
			local::local_background,
			local::local_jmap_session,
			local::local_jmap_request,
			local::local_jmap_download,
			local::local_dav_request,
			local::local_dav_save,
			local::local_dav_config,
			local::local_dav_remove
		])
		.build(tauri::generate_context!())
		.expect("RabbitMail could not start")
		.run(|_app, _event| {
			#[cfg(target_os = "macos")]
			if let tauri::RunEvent::Reopen { .. } = _event {
				tray::show_main(_app);
			}
		});
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn cleans_notification_text() {
		assert_eq!(notification_text(" New\nmail ", 120), "New mail");
		assert_eq!(notification_text("abcdef", 3), "abc");
	}

	#[test]
	fn opens_only_web_and_mail_links() {
		assert!(external_url("https://rabbitmail.org/").is_ok());
		assert!(external_url("http://example.com/path").is_ok());
		assert!(external_url("mailto:ana@example.com").is_ok());

		for blocked in [
			"javascript:alert(1)",
			"file:///etc/passwd",
			"tauri://localhost/",
			"https://user:secret@example.com/",
			"data:text/html,hello",
			"not a link",
		] {
			assert!(external_url(blocked).is_err(), "{blocked}");
		}
	}

	#[test]
	fn keeps_only_app_pages_inside_the_window() {
		for allowed in [
			"tauri://localhost/index.html",
			"http://tauri.localhost/",
			"https://tauri.localhost/",
			"about:blank",
			"about:srcdoc",
		] {
			assert!(app_page(&Url::parse(allowed).unwrap()), "{allowed}");
		}

		for blocked in [
			"https://example.com/",
			"tauri://example.com/",
			"http://tauri.localhost.example.com/",
			"about:config",
		] {
			assert!(!app_page(&Url::parse(blocked).unwrap()), "{blocked}");
		}
	}

	#[test]
	fn allows_only_the_active_challenge_frames() {
		let page =
			Url::parse("https://mail.example.com/turnstile?action=login&origin=tauri%3A%2F%2Flocalhost")
				.unwrap();
		assert!(is_turnstile_navigation(&page, &page));
		assert!(is_turnstile_navigation(
			&Url::parse("https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b").unwrap(),
			&page
		));
		assert!(!is_turnstile_navigation(
			&Url::parse("https://mail.example.com/turnstile?action=register").unwrap(),
			&page
		));
		assert!(!is_turnstile_navigation(
			&Url::parse("https://other.example.com/turnstile").unwrap(),
			&page
		));
		assert!(!is_turnstile_navigation(
			&Url::parse("http://challenges.cloudflare.com/").unwrap(),
			&page
		));
	}
}
