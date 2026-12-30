use super::account::{self, Auth};
use super::imap::{self, Credential};
use super::{jmap_unseen, oauth};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::Duration;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
	directory: String,
	accounts: Vec<AccountInput>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountInput {
	id: String,
	imap_password: Option<String>,
	refresh_token: Option<String>,
	uid_validity: Option<u32>,
	uid_next: Option<u32>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Outcome {
	id: String,
	email: String,
	uid_validity: Option<u32>,
	uid_next: Option<u32>,
	count: usize,
	from: Option<String>,
	subject: Option<String>,
	refresh_token: Option<String>,
	error: Option<String>,
}

const JMAP_MARKER: u32 = 1;

fn latin1(bytes: &[u8]) -> String {
	bytes.iter().map(|byte| *byte as char).collect()
}

fn decode_word(charset: &str, encoding: &str, text: &str) -> Option<String> {
	let bytes = match encoding.to_ascii_uppercase().as_str() {
		"B" => STANDARD.decode(text.trim()).ok()?,
		"Q" => {
			let mut output = Vec::with_capacity(text.len());
			let mut input = text.bytes();
			while let Some(byte) = input.next() {
				match byte {
					b'_' => output.push(b' '),
					b'=' => {
						let high = (input.next()? as char).to_digit(16)?;
						let low = (input.next()? as char).to_digit(16)?;
						output.push((high * 16 + low) as u8);
					}
					other => output.push(other),
				}
			}
			output
		}
		_ => return None,
	};
	let charset = charset.split('*').next().unwrap_or("").to_ascii_lowercase();
	Some(match charset.as_str() {
		"iso-8859-1" | "latin1" | "us-ascii" | "windows-1252" => latin1(&bytes),
		_ => String::from_utf8_lossy(&bytes).to_string(),
	})
}

pub fn decode_words(value: &str) -> String {
	let mut output = String::new();
	let mut rest = value;
	let mut after_word = false;
	while let Some(start) = rest.find("=?") {
		let before = &rest[..start];
		let parsed = rest[start + 2..].splitn(3, '?').collect::<Vec<_>>();
		let decoded = (parsed.len() == 3)
			.then(|| {
				parsed[2]
					.find("?=")
					.map(|end| (parsed[0], parsed[1], &parsed[2][..end]))
			})
			.flatten()
			.and_then(|(charset, encoding, text)| {
				decode_word(charset, encoding, text)
					.map(|word| (word, charset.len() + encoding.len() + text.len() + 6))
			});
		match decoded {
			Some((word, length)) => {
				if !(after_word && before.trim().is_empty()) {
					output.push_str(before);
				}
				output.push_str(&word);
				rest = &rest[start + length..];
				after_word = true;
			}
			None => {
				output.push_str(&rest[..start + 2]);
				rest = &rest[start + 2..];
				after_word = false;
			}
		}
	}
	output.push_str(rest);
	output
}

pub fn header_value(header: &str, name: &str) -> Option<String> {
	let mut value: Option<String> = None;
	for line in header.split('\n') {
		let line = line.trim_end_matches('\r');
		if line.is_empty() {
			break;
		}
		if line.starts_with([' ', '\t']) {
			if let Some(current) = value.as_mut() {
				current.push(' ');
				current.push_str(line.trim());
			}
			continue;
		}
		if value.is_some() {
			break;
		}
		if let Some((key, rest)) = line.split_once(':') {
			if key.trim().eq_ignore_ascii_case(name) {
				value = Some(rest.trim().to_string());
			}
		}
	}
	value.map(|text| {
		decode_words(&text)
			.chars()
			.filter(|character| !character.is_control())
			.take(200)
			.collect()
	})
}

pub fn sender_name(from: &str) -> String {
	match from.rsplit_once('<') {
		Some((name, address)) => {
			let name = name.trim().trim_matches('"').trim();
			if name.is_empty() {
				address.trim_end_matches('>').trim().to_string()
			} else {
				name.to_string()
			}
		}
		None => from.trim().to_string(),
	}
}

async fn check_one(directory: &Path, input: AccountInput) -> Outcome {
	let mut outcome = Outcome {
		id: input.id.clone(),
		..Outcome::default()
	};
	let result: Result<(), String> = async {
		let account = account::read_from(directory, &input.id)?;
		outcome.email = account.email.clone();
		if let Some(settings) = &account.jmap {
			let password = input
				.imap_password
				.as_deref()
				.ok_or("The password is missing")?;
			let since = input
				.uid_next
				.filter(|_| input.uid_validity == Some(JMAP_MARKER));
			let fresh = jmap_unseen::unseen(settings, password, since).await?;
			outcome.uid_validity = Some(JMAP_MARKER);
			outcome.uid_next = fresh.marker;
			outcome.count = fresh.count;
			outcome.from = fresh.from;
			outcome.subject = fresh.subject;
			return Ok(());
		}
		let credential = match account.auth {
			Auth::Password => Credential::Password(
				input
					.imap_password
					.clone()
					.ok_or("The password is missing")?,
			),
			Auth::Oauth => {
				let provider = account
					.oauth_provider
					.as_deref()
					.ok_or("The sign-in provider is missing")?;
				let refresh = input
					.refresh_token
					.as_deref()
					.ok_or("Sign in to this account again")?;
				let (access, rotated) = oauth::refresh_access(provider, refresh).await?;
				outcome.refresh_token = rotated;
				Credential::Bearer(access)
			}
		};
		let mut connection = imap::connect(&account.imap, &credential).await?;
		let status = imap::select(&mut connection, "INBOX").await?;
		outcome.uid_validity = Some(status.uid_validity);
		outcome.uid_next = Some(status.uid_next);

		if let (Some(validity), Some(next)) = (input.uid_validity, input.uid_next) {
			if validity == status.uid_validity && next < status.uid_next {
				let fresh = imap::unseen_since(&mut connection, "INBOX", next).await?;
				outcome.count = fresh.len();
				if let Some(latest) = fresh.last() {
					let summaries = imap::summaries(&mut connection, "INBOX", &[*latest], false)
						.await
						.unwrap_or_default();
					if let Some(summary) = summaries.first() {
						let header =
							String::from_utf8_lossy(&STANDARD.decode(&summary.header).unwrap_or_default())
								.to_string();
						outcome.from = header_value(&header, "From")
							.map(|from| sender_name(&from))
							.filter(|name| !name.is_empty());
						outcome.subject = header_value(&header, "Subject");
					}
				}
			}
		}

		let _ = tokio::time::timeout(Duration::from_secs(5), connection.session.logout()).await;
		Ok(())
	}
	.await;

	if let Err(error) = result {
		outcome.error = Some(error);
	}
	outcome
}

pub fn check(input: &str) -> String {
	let Ok(input) = serde_json::from_str::<Input>(input) else {
		return "[]".to_string();
	};
	let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
	else {
		return "[]".to_string();
	};
	let directory = std::path::PathBuf::from(&input.directory);
	let outcomes = runtime.block_on(async {
		let mut outcomes = Vec::with_capacity(input.accounts.len());
		for account in input.accounts.into_iter().take(20) {
			let id = account.id.clone();
			match tokio::time::timeout(Duration::from_secs(90), check_one(&directory, account)).await {
				Ok(outcome) => outcomes.push(outcome),
				Err(_) => outcomes.push(Outcome {
					id,
					error: Some("The mail server took too long to answer".to_string()),
					..Outcome::default()
				}),
			}
		}
		outcomes
	});
	serde_json::to_string(&outcomes).unwrap_or_else(|_| "[]".to_string())
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_rabbitcompany_rabbitmail_MailCheckNative_check<'local>(
	mut env: jni::JNIEnv<'local>,
	_class: jni::objects::JClass<'local>,
	input: jni::objects::JString<'local>,
) -> jni::sys::jstring {
	let input: String = match env.get_string(&input) {
		Ok(value) => value.into(),
		Err(_) => return std::ptr::null_mut(),
	};
	let output = check(&input);
	env
		.new_string(output)
		.map(|value| value.into_raw())
		.unwrap_or(std::ptr::null_mut())
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn decodes_encoded_words() {
		assert_eq!(decode_words("=?UTF-8?Q?Pozdrav_=C5=A1ef?="), "Pozdrav šef");
		assert_eq!(
			decode_words("=?utf-8?B?xb1pZ2E=?= =?utf-8?B?IFphamM=?= <z@example.com>"),
			"Žiga Zajc <z@example.com>"
		);
		assert_eq!(decode_words("Caf=?ISO-8859-1?Q?=E9?= time"), "Café time");
		assert_eq!(decode_words("plain =? text"), "plain =? text");
	}

	#[test]
	fn reads_folded_headers() {
		let header = "Subject: Hello\r\n there\r\nFrom: \"Bob B\" <bob@example.com>\r\n\r\nBody: no";
		assert_eq!(
			header_value(header, "subject").as_deref(),
			Some("Hello there")
		);
		assert_eq!(sender_name(&header_value(header, "From").unwrap()), "Bob B");
		assert_eq!(sender_name("<only@example.com>"), "only@example.com");
		assert!(header_value(header, "Body").is_none());
	}

	#[test]
	fn ignores_bad_input() {
		assert_eq!(check("not json"), "[]");
		let output = check(r#"{"directory":"/nonexistent","accounts":[{"id":"abcdefgh12"}]}"#);
		assert!(output.contains("not set up on this device"));
	}
}
