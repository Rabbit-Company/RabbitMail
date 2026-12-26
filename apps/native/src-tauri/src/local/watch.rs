use super::imap::{self, Connection};
use serde::Serialize;
use std::future::Future;
use std::time::Duration;
use tauri::ipc::Channel;

const IDLE_WINDOW: Duration = Duration::from_secs(9 * 60);
const POLL_INTERVAL: Duration = Duration::from_secs(120);
const MAX_BACKOFF: Duration = Duration::from_secs(15 * 60);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Event {
	Changed,
	Online { idle: bool },
	Offline { message: String },
}

fn send(channel: &Channel<Event>, event: Event) -> bool {
	channel.send(event).is_ok()
}

async fn idle(connection: Connection, channel: &Channel<Event>) -> Result<Connection, String> {
	let mut handle = connection.session.idle();
	tokio::time::timeout(Duration::from_secs(30), handle.init())
		.await
		.map_err(|_| "The mail server did not start watching".to_string())?
		.map_err(imap::describe)?;
	let (wait, _stop) = handle.wait_with_timeout(IDLE_WINDOW);
	let outcome = wait.await.map_err(imap::describe)?;
	let session = tokio::time::timeout(Duration::from_secs(30), handle.done())
		.await
		.map_err(|_| "The mail server did not stop watching".to_string())?
		.map_err(imap::describe)?;
	if matches!(
		outcome,
		async_imap::extensions::idle::IdleResponse::NewData(_)
	) && !send(channel, Event::Changed)
	{
		return Err(String::new());
	}
	Ok(Connection {
		session,
		selected: connection.selected,
		capabilities: connection.capabilities,
		used: std::time::Instant::now(),
	})
}

async fn session<F, Fut>(connect: &F, channel: &Channel<Event>) -> Result<(), String>
where
	F: Fn() -> Fut,
	Fut: Future<Output = Result<Connection, String>>,
{
	let mut connection = connect().await?;
	imap::select(&mut connection, "INBOX").await?;
	let watching = connection.capabilities.idle;
	if !send(channel, Event::Online { idle: watching }) {
		return Ok(());
	}
	if !watching {
		drop(connection);
		loop {
			tokio::time::sleep(POLL_INTERVAL).await;
			if !send(channel, Event::Changed) {
				return Ok(());
			}
		}
	}
	loop {
		while connection.session.unsolicited_responses.try_recv().is_ok() {}
		connection = match idle(connection, channel).await {
			Ok(connection) => connection,
			Err(message) if message.is_empty() => return Ok(()),
			Err(message) => return Err(message),
		};
	}
}

pub async fn run<F, Fut>(connect: F, channel: Channel<Event>)
where
	F: Fn() -> Fut,
	Fut: Future<Output = Result<Connection, String>>,
{
	let mut backoff = Duration::from_secs(5);
	loop {
		let started = std::time::Instant::now();
		match session(&connect, &channel).await {
			Ok(()) => return,
			Err(message) => {
				if !send(&channel, Event::Offline { message }) {
					return;
				}
			}
		}
		if started.elapsed() > Duration::from_secs(120) {
			backoff = Duration::from_secs(5);
		}
		tokio::time::sleep(backoff).await;
		backoff = (backoff * 2).min(MAX_BACKOFF);
		if !send(&channel, Event::Changed) {
			return;
		}
	}
}
