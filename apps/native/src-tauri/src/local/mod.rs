mod account;
#[cfg(any(target_os = "android", test))]
mod background;
mod dav;
mod discover;
mod http;
mod imap;
mod oauth;
mod secret;
mod smtp;
mod tls;
mod utf7;
mod watch;

use account::{Account, Auth};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use futures_util::future::BoxFuture;
use imap::{Connection, Credential};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::async_runtime::JoinHandle;
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Runtime, State};

const STALE_AFTER: Duration = Duration::from_secs(240);
const OPERATION_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_MESSAGE: usize = 60 * 1024 * 1024;

type Slot = Arc<tokio::sync::Mutex<Option<Connection>>>;

#[derive(Default)]
pub struct LocalMail {
	pool: Mutex<HashMap<String, Slot>>,
	watchers: Mutex<HashMap<String, JoinHandle<()>>>,
}

impl LocalMail {
	fn slot(&self, id: &str) -> Slot {
		let mut pool = self
			.pool
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		pool.entry(id.to_string()).or_default().clone()
	}

	fn drop_connection(&self, id: &str) {
		let mut pool = self
			.pool
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		pool.remove(id);
	}

	fn stop_watcher(&self, id: &str) {
		let mut watchers = self
			.watchers
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		if let Some(handle) = watchers.remove(id) {
			handle.abort();
		}
	}
}

fn existing<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<Account, String> {
	if !account::valid_id(id) {
		return Err("The account is invalid".to_string());
	}
	account::read(app, id)
}

async fn imap_credential<R: Runtime>(
	app: &AppHandle<R>,
	account: &Account,
) -> Result<Credential, String> {
	match account.auth {
		Auth::Oauth => Ok(Credential::Bearer(oauth::access_token(app, account).await?)),
		Auth::Password => secret::get(app, &account.id, "imap")
			.await?
			.map(Credential::Password)
			.ok_or_else(|| {
				"The password for this account is missing. Enter it again in the account settings"
					.to_string()
			}),
	}
}

async fn smtp_credential<R: Runtime>(
	app: &AppHandle<R>,
	account: &Account,
) -> Result<Credential, String> {
	match account.auth {
		Auth::Oauth => Ok(Credential::Bearer(oauth::access_token(app, account).await?)),
		Auth::Password => match secret::get(app, &account.id, "smtp").await? {
			Some(password) => Ok(Credential::Password(password)),
			None => imap_credential(app, account).await,
		},
	}
}

async fn with<R, T, F>(
	app: &AppHandle<R>,
	state: &LocalMail,
	id: &str,
	work: F,
) -> Result<T, String>
where
	R: Runtime,
	F: for<'a> FnOnce(&'a mut Connection) -> BoxFuture<'a, Result<T, String>>,
{
	let account = existing(app, id)?;
	let slot = state.slot(id);
	let mut guard = slot.lock().await;

	if let Some(connection) = guard.as_mut()
		&& connection.used.elapsed() > STALE_AFTER
	{
		let alive = tokio::time::timeout(Duration::from_secs(15), connection.session.noop()).await;
		if !matches!(alive, Ok(Ok(()))) {
			*guard = None;
		}
	}
	if guard.is_none() {
		let credential = imap_credential(app, &account).await?;
		*guard = Some(imap::connect(&account.imap, &credential).await?);
	}

	let Some(connection) = guard.as_mut() else {
		return Err("The mail server is unavailable".to_string());
	};
	match tokio::time::timeout(OPERATION_TIMEOUT, work(connection)).await {
		Ok(Ok(value)) => {
			connection.used = Instant::now();
			while connection.session.unsolicited_responses.try_recv().is_ok() {}
			Ok(value)
		}
		Ok(Err(error)) => {
			*guard = None;
			Err(error)
		}
		Err(_) => {
			*guard = None;
			Err("The mail server took too long to answer".to_string())
		}
	}
}

fn decode(value: &str) -> Result<Vec<u8>, String> {
	if value.len() > MAX_MESSAGE / 3 * 4 + 4 {
		return Err("The message is too large".to_string());
	}
	STANDARD
		.decode(value)
		.map_err(|_| "The message is invalid".to_string())
}

fn labelled(error: String, part: &str, label: &str) -> String {
	match error.strip_prefix(tls::UNTRUSTED_PREFIX) {
		Some(fingerprint) => format!("{}{part}:{fingerprint}", tls::UNTRUSTED_PREFIX),
		None => format!("{label}: {error}"),
	}
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
	account: Account,
	capabilities: imap::Capabilities,
}

#[tauri::command]
pub async fn local_account_save<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	mut account: Account,
	imap_password: Option<String>,
	smtp_password: Option<String>,
) -> Result<Saved, String> {
	account.email = account.email.trim().to_string();
	account.display_name = account.display_name.trim().to_string();
	account.imap.host = account.imap.host.trim().to_ascii_lowercase();
	account.smtp.host = account.smtp.host.trim().to_ascii_lowercase();
	account.validate()?;
	let previous = account::read(&app, &account.id).ok();
	let imap_password = imap_password.filter(|value| !value.is_empty());
	let smtp_password = smtp_password.filter(|value| !value.is_empty());
	account::Secrets {
		imap_password: imap_password.clone(),
		smtp_password: smtp_password.clone(),
		refresh_token: None,
	}
	.validate()?;

	let mut kept_smtp_secret = false;
	let (imap_credential, smtp_credential) = match account.auth {
		Auth::Oauth => {
			let token = oauth::access_token(&app, &account).await?;
			(Credential::Bearer(token.clone()), Credential::Bearer(token))
		}
		Auth::Password => {
			let same = |old: &account::Server, new: &account::Server| {
				old.host == new.host && old.username == new.username
			};
			let previous = previous
				.as_ref()
				.filter(|previous| previous.auth == Auth::Password);
			let imap_kept = previous.is_some_and(|previous| same(&previous.imap, &account.imap));
			let smtp_kept = previous.is_some_and(|previous| same(&previous.smtp, &account.smtp));
			let stored_imap = if imap_kept {
				secret::get(&app, &account.id, "imap").await?
			} else {
				None
			};
			let stored_smtp = if smtp_kept {
				secret::get(&app, &account.id, "smtp").await?
			} else {
				None
			};
			let imap = imap_password
				.clone()
				.or(stored_imap)
				.ok_or("Enter the password again, because the incoming mail server changed")?;
			kept_smtp_secret = smtp_password.is_none() && stored_smtp.is_some();
			let smtp = match (&smtp_password, stored_smtp) {
				(Some(password), _) => password.clone(),
				(None, Some(stored)) => stored,
				(None, None) if imap_password.is_some() || smtp_kept => imap.clone(),
				(None, None) => {
					return Err(
						"Enter the password again, because the outgoing mail server changed".to_string(),
					);
				}
			};
			(Credential::Password(imap), Credential::Password(smtp))
		}
	};

	let connection = imap::connect(&account.imap, &imap_credential)
		.await
		.map_err(|error| labelled(error, "imap", "Incoming mail (IMAP)"))?;
	let capabilities = connection.capabilities;
	let mut session = connection.session;
	let _ = tokio::time::timeout(Duration::from_secs(5), session.logout()).await;
	smtp::test(&account.smtp, &smtp_credential)
		.await
		.map_err(|error| labelled(error, "smtp", "Outgoing mail (SMTP)"))?;

	match account.auth {
		Auth::Oauth => {
			secret::clear(&app, &account.id, "imap").await?;
			secret::clear(&app, &account.id, "smtp").await?;
		}
		Auth::Password => {
			if let Some(password) = &imap_password {
				secret::set(&app, &account.id, "imap", password).await?;
			}
			match (&smtp_password, &imap_password) {
				(Some(password), _) => secret::set(&app, &account.id, "smtp", password).await?,
				(None, Some(_)) if !kept_smtp_secret => secret::clear(&app, &account.id, "smtp").await?,
				(None, Some(_)) => {}
				(None, None) => {}
			}
			secret::clear(&app, &account.id, "refresh").await?;
			oauth::forget(&account.id);
		}
	}
	account::write(&app, &account)?;
	state.drop_connection(&account.id);
	Ok(Saved {
		account,
		capabilities,
	})
}

#[tauri::command]
pub fn local_account_config<R: Runtime>(app: AppHandle<R>, id: String) -> Result<Account, String> {
	existing(&app, &id)
}

#[tauri::command]
pub async fn local_account_remove<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
) -> Result<(), String> {
	if !account::valid_id(&id) {
		return Err("The account is invalid".to_string());
	}
	state.stop_watcher(&id);
	state.drop_connection(&id);
	oauth::forget(&id);
	secret::forget(&app, &id).await?;
	dav::remove(&app, &id).await?;
	account::remove(&app, &id)
}

#[tauri::command]
pub async fn local_dav_request<R: Runtime>(
	app: AppHandle<R>,
	id: String,
	request: dav::Request,
	setup: Option<dav::Setup>,
) -> Result<dav::Answer, String> {
	let account = existing(&app, &id)?;
	dav::request(&app, &account, request, setup).await
}

#[tauri::command]
pub async fn local_dav_save<R: Runtime>(
	app: AppHandle<R>,
	id: String,
	config: dav::Config,
	password: Option<String>,
) -> Result<dav::Config, String> {
	let account = existing(&app, &id)?;
	dav::save(&app, &account, config, password).await
}

#[tauri::command]
pub fn local_dav_config<R: Runtime>(
	app: AppHandle<R>,
	id: String,
) -> Result<Option<dav::Config>, String> {
	existing(&app, &id)?;
	dav::read(&app, &id)
}

#[tauri::command]
pub async fn local_dav_remove<R: Runtime>(app: AppHandle<R>, id: String) -> Result<(), String> {
	existing(&app, &id)?;
	dav::remove(&app, &id).await
}

#[tauri::command]
pub async fn local_cache_key<R: Runtime>(app: AppHandle<R>, id: String) -> Result<String, String> {
	existing(&app, &id)?;
	secret::cache_key(&app, &id).await
}

#[tauri::command]
pub async fn local_discover(email: String) -> Result<Option<discover::Suggestion>, String> {
	discover::discover(&email).await
}

#[tauri::command]
pub fn local_oauth_providers() -> Vec<&'static str> {
	oauth::configured()
}

#[tauri::command]
pub async fn local_oauth_sign_in<R: Runtime>(
	app: AppHandle<R>,
	id: String,
	provider: String,
	email: String,
) -> Result<(), String> {
	if !account::valid_id(&id) || !account::valid_email(email.trim()) {
		return Err("The account is invalid".to_string());
	}
	oauth::sign_in(&app, &id, &provider, email.trim()).await
}

#[tauri::command]
pub async fn local_folders<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
) -> Result<Vec<imap::Folder>, String> {
	with(&app, &state, &id, |connection| {
		Box::pin(imap::folders(connection))
	})
	.await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
	status: imap::FolderStatus,
	capabilities: imap::Capabilities,
}

#[tauri::command]
pub async fn local_folder_status<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
	path: String,
) -> Result<Opened, String> {
	with(&app, &state, &id, |connection| {
		Box::pin(async move {
			let status = imap::select(connection, &path).await?;
			Ok(Opened {
				status,
				capabilities: connection.capabilities,
			})
		})
	})
	.await
}

#[tauri::command]
pub async fn local_folder_counts<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
	paths: Vec<String>,
) -> Result<Vec<imap::FolderCount>, String> {
	with(&app, &state, &id, |connection| {
		Box::pin(async move { imap::counts(connection, &paths).await })
	})
	.await
}

#[tauri::command]
pub async fn local_folder_uids<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
	path: String,
) -> Result<Vec<u32>, String> {
	with(&app, &state, &id, |connection| {
		Box::pin(async move { imap::uids(connection, &path).await })
	})
	.await
}

#[tauri::command]
pub async fn local_fetch_summaries<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
	path: String,
	uids: Vec<u32>,
	preview: bool,
) -> Result<Vec<imap::Summary>, String> {
	with(&app, &state, &id, |connection| {
		Box::pin(async move { imap::summaries(connection, &path, &uids, preview).await })
	})
	.await
}

#[tauri::command]
pub async fn local_fetch_flags<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
	path: String,
	uids: Vec<u32>,
	changed_since: Option<u64>,
) -> Result<Vec<imap::FlagState>, String> {
	with(&app, &state, &id, |connection| {
		Box::pin(async move { imap::flags(connection, &path, &uids, changed_since).await })
	})
	.await
}

#[tauri::command]
pub async fn local_fetch_message<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
	path: String,
	uid: u32,
) -> Result<Response, String> {
	let raw = with(&app, &state, &id, |connection| {
		Box::pin(async move { imap::message(connection, &path, uid).await })
	})
	.await?;
	Ok(Response::new(raw))
}

#[tauri::command]
pub async fn local_store_flags<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
	path: String,
	uids: Vec<u32>,
	add: Vec<String>,
	remove: Vec<String>,
) -> Result<(), String> {
	with(&app, &state, &id, |connection| {
		Box::pin(async move { imap::store(connection, &path, &uids, &add, &remove).await })
	})
	.await
}

#[tauri::command]
pub async fn local_move<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
	path: String,
	uids: Vec<u32>,
	target: String,
) -> Result<(), String> {
	with(&app, &state, &id, |connection| {
		Box::pin(async move { imap::r#move(connection, &path, &uids, &target).await })
	})
	.await
}

#[tauri::command]
pub async fn local_delete<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
	path: String,
	uids: Vec<u32>,
) -> Result<(), String> {
	with(&app, &state, &id, |connection| {
		Box::pin(async move { imap::delete(connection, &path, &uids).await })
	})
	.await
}

#[tauri::command]
pub async fn local_append<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
	path: String,
	raw: String,
	flags: Vec<String>,
) -> Result<(), String> {
	let raw = decode(&raw)?;
	with(&app, &state, &id, |connection| {
		Box::pin(async move { imap::append(connection, &path, &raw, &flags).await })
	})
	.await
}

#[tauri::command]
pub async fn local_search<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
	path: String,
	text: String,
) -> Result<Vec<u32>, String> {
	with(&app, &state, &id, |connection| {
		Box::pin(async move { imap::search(connection, &path, &text).await })
	})
	.await
}

#[tauri::command]
pub async fn local_create_folder<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
	name: String,
) -> Result<String, String> {
	with(&app, &state, &id, |connection| {
		Box::pin(async move { imap::create(connection, &name).await })
	})
	.await
}

#[tauri::command]
pub async fn local_send<R: Runtime>(
	app: AppHandle<R>,
	id: String,
	from: String,
	recipients: Vec<String>,
	raw: String,
) -> Result<smtp::SendResult, String> {
	let account = existing(&app, &id)?;
	let raw = decode(&raw)?;
	let credential = smtp_credential(&app, &account).await?;
	smtp::send(&account.smtp, &credential, &from, &recipients, &raw).await
}

#[tauri::command]
pub async fn local_watch<R: Runtime>(
	app: AppHandle<R>,
	state: State<'_, LocalMail>,
	id: String,
	channel: Channel<watch::Event>,
) -> Result<(), String> {
	existing(&app, &id)?;
	state.stop_watcher(&id);
	let worker = app.clone();
	let account_id = id.clone();
	let handle = tauri::async_runtime::spawn(async move {
		let connect = || {
			let app = worker.clone();
			let id = account_id.clone();
			async move {
				let account = existing(&app, &id)?;
				let credential = imap_credential(&app, &account).await?;
				imap::connect(&account.imap, &credential).await
			}
		};
		watch::run(connect, channel).await;
	});
	state
		.watchers
		.lock()
		.unwrap_or_else(|poisoned| poisoned.into_inner())
		.insert(id, handle);
	Ok(())
}

#[tauri::command]
pub async fn local_unsubscribe(url: String) -> Result<(), String> {
	let parsed =
		url::Url::parse(&url).map_err(|_| "The unsubscribe address is invalid".to_string())?;
	let allowed = parsed.scheme() == "https"
		&& parsed.username().is_empty()
		&& parsed.password().is_none()
		&& matches!(parsed.host(), Some(url::Host::Domain(domain)) if domain.contains('.') && !domain.ends_with(".local") && !domain.ends_with(".localhost"));
	if !allowed || url.len() > 2048 {
		return Err("The unsubscribe address is not allowed".to_string());
	}
	let response = http::request(
		"POST",
		parsed.as_str(),
		Some("application/x-www-form-urlencoded"),
		"List-Unsubscribe=One-Click",
	)
	.await?;
	if (200..300).contains(&response.status) {
		Ok(())
	} else {
		Err(format!(
			"The sender answered with status {}",
			response.status
		))
	}
}

#[tauri::command]
pub async fn local_background<R: Runtime>(
	app: AppHandle<R>,
	enabled: bool,
) -> Result<bool, String> {
	#[cfg(target_os = "android")]
	{
		let directory = account::directory_path(&app)?.to_string_lossy().to_string();
		let result = tauri::async_runtime::spawn_blocking(move || {
			crate::mobile::call(
				&app,
				"setMailCheck",
				serde_json::json!({ "enabled": enabled, "directory": directory }),
			)
		})
		.await
		.map_err(|error| error.to_string())??;
		Ok(
			result
				.get("enabled")
				.and_then(serde_json::Value::as_bool)
				.unwrap_or(false),
		)
	}
	#[cfg(not(target_os = "android"))]
	{
		let _ = (app, enabled);
		Ok(false)
	}
}

#[tauri::command]
pub fn local_unwatch(state: State<'_, LocalMail>, id: String) {
	state.stop_watcher(&id);
}
