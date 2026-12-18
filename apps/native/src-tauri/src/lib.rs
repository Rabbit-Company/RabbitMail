use tauri::plugin::{Builder as PluginBuilder, TauriPlugin};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_opener::OpenerExt;
use url::Url;

mod session;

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

fn navigation_guard<R: Runtime>() -> TauriPlugin<R> {
	PluginBuilder::new("navigation-guard")
		.on_navigation(|webview, url| {
			if app_page(url) {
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
	tauri::Builder::default()
		.plugin(tauri_plugin_opener::init())
		.plugin(navigation_guard())
		.invoke_handler(tauri::generate_handler![
			open_url,
			session::session_token,
			session::set_session_token,
			session::clear_session_token
		])
		.run(tauri::generate_context!())
		.expect("RabbitMail could not start");
}

#[cfg(test)]
mod tests {
	use super::*;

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
}
