use super::account::Jmap;
use super::http;
use super::jmap::{self, Opened};
use serde_json::{Value, json};
use url::Url;

const CORE: &str = "urn:ietf:params:jmap:core";

fn address(opened: &Opened, key: &str) -> Option<Url> {
	opened
		.base
		.join(opened.value.get(key)?.as_str()?)
		.ok()
		.filter(|url| url.scheme() == "https")
}

fn account(opened: &Opened) -> Option<&str> {
	opened
		.value
		.get("primaryAccounts")?
		.get(jmap::MAIL)?
		.as_str()
}

async fn call(
	jmap: &Jmap,
	password: &str,
	opened: &Opened,
	calls: Value,
) -> Result<Vec<Value>, String> {
	let url = address(opened, "apiUrl").ok_or("The server sent an invalid JMAP session")?;
	let body = json!({ "using": [CORE, jmap::MAIL], "methodCalls": calls }).to_string();
	let headers = [
		("Accept", "application/json".to_string()),
		("Authorization", jmap::authorization(jmap, password)),
		("Content-Type", "application/json".to_string()),
	];
	let response = http::send(http::Request {
		method: "POST",
		url: &url,
		headers: &headers,
		body: body.as_bytes(),
		limit: jmap::API_LIMIT,
		pinned: jmap.pinned_certificate.as_deref(),
	})
	.await?;
	if response.status != 200 {
		return Err(format!("The JMAP server answered {}", response.status));
	}
	let answer: Value = serde_json::from_slice(&response.bytes)
		.map_err(|_| "The JMAP server sent an answer that cannot be read".to_string())?;
	answer
		.get("methodResponses")
		.and_then(|responses| responses.as_array())
		.cloned()
		.ok_or_else(|| "The JMAP server sent an answer that cannot be read".to_string())
}

fn answer<'a>(responses: &'a [Value], name: &str, tag: &str) -> Option<&'a Value> {
	responses.iter().find_map(|response| {
		let parts = response.as_array()?;
		(parts.first()?.as_str()? == name && parts.get(2)?.as_str()? == tag)
			.then(|| parts.get(1))
			.flatten()
	})
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Fresh {
	pub marker: Option<u32>,
	pub count: usize,
	pub from: Option<String>,
	pub subject: Option<String>,
}

fn seconds(date: &str) -> Option<u32> {
	let (day, rest) = date.split_once('T')?;
	let mut parts = day.split('-').map(|part| part.parse::<i64>().ok());
	let (year, month, date) = (parts.next()??, parts.next()??, parts.next()??);
	let clock = rest.get(..8)?;
	let mut clock = clock.split(':').map(|part| part.parse::<i64>().ok());
	let (hour, minute, second) = (clock.next()??, clock.next()??, clock.next()??);
	let zone = &rest[8..];
	let zone =
		zone.trim_start_matches(|character: char| character == '.' || character.is_ascii_digit());
	let offset = match zone {
		"Z" | "z" | "" => 0,
		_ => {
			let sign = if zone.starts_with('-') { -1 } else { 1 };
			let (hours, minutes) = zone.get(1..)?.split_once(':')?;
			sign * (hours.parse::<i64>().ok()? * 3600 + minutes.parse::<i64>().ok()? * 60)
		}
	};
	let shifted = if month <= 2 { year - 1 } else { year };
	let era = shifted.div_euclid(400);
	let of_era = shifted.rem_euclid(400);
	let of_year = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + date - 1;
	let days = era * 146_097 + of_era * 365 + of_era / 4 - of_era / 100 + of_year - 719_468;
	u32::try_from(days * 86_400 + hour * 3600 + minute * 60 + second - offset).ok()
}

fn stamp(seconds: u32) -> String {
	let days = i64::from(seconds / 86_400);
	let rest = seconds % 86_400;
	let shifted = days + 719_468;
	let era = shifted.div_euclid(146_097);
	let of_era = shifted.rem_euclid(146_097);
	let year_of_era = (of_era - of_era / 1460 + of_era / 36_524 - of_era / 146_096) / 365;
	let of_year = of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
	let shifted_month = (5 * of_year + 2) / 153;
	let day = of_year - (153 * shifted_month + 2) / 5 + 1;
	let month = if shifted_month < 10 {
		shifted_month + 3
	} else {
		shifted_month - 9
	};
	let year = year_of_era + era * 400 + i64::from(month <= 2);
	format!(
		"{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
		rest / 3600,
		rest % 3600 / 60,
		rest % 60
	)
}

fn clean(value: &str) -> String {
	value
		.chars()
		.filter(|character| !character.is_control())
		.take(200)
		.collect::<String>()
		.trim()
		.to_string()
}

fn read_fresh(responses: &[Value], known: bool) -> Fresh {
	let newest = answer(responses, "Email/get", "newest")
		.and_then(|result| {
			result
				.get("list")?
				.as_array()?
				.first()?
				.get("receivedAt")?
				.as_str()
		})
		.and_then(seconds);
	let mut fresh = Fresh {
		marker: Some(newest.map_or(1, |value| value.saturating_add(1))),
		..Fresh::default()
	};
	if !known {
		return fresh;
	}
	let found = answer(responses, "Email/query", "unseen");
	let ids = found
		.and_then(|result| result.get("ids")?.as_array())
		.map_or(0, Vec::len);
	fresh.count = found
		.and_then(|result| result.get("total")?.as_u64())
		.and_then(|total| usize::try_from(total).ok())
		.unwrap_or(ids)
		.max(ids);
	let latest = answer(responses, "Email/get", "latest")
		.and_then(|result| result.get("list")?.as_array())
		.and_then(|list| {
			list.iter().max_by_key(|email| {
				email
					.get("receivedAt")
					.and_then(Value::as_str)
					.and_then(seconds)
			})
		});
	if let Some(email) = latest {
		fresh.from = email
			.get("from")
			.and_then(|from| from.as_array()?.first())
			.and_then(|sender| {
				let name = sender.get("name").and_then(Value::as_str).map(clean);
				let address = sender.get("email").and_then(Value::as_str).map(clean);
				name.filter(|name| !name.is_empty()).or(address)
			})
			.filter(|name| !name.is_empty());
		fresh.subject = email.get("subject").and_then(Value::as_str).map(clean);
	}
	fresh
}

pub async fn unseen(jmap: &Jmap, password: &str, since: Option<u32>) -> Result<Fresh, String> {
	let opened = jmap::open(jmap, password).await?;
	let account = account(&opened)
		.ok_or("This server does not offer mail over JMAP")?
		.to_string();
	let folders = call(
		jmap,
		password,
		&opened,
		json!([["Mailbox/get", { "accountId": account, "ids": null, "properties": ["role", "name", "parentId"] }, "folders"]]),
	)
	.await?;
	let list = answer(&folders, "Mailbox/get", "folders")
		.and_then(|result| result.get("list")?.as_array())
		.ok_or("The JMAP server did not list the folders")?;
	let role = |folder: &&Value| folder.get("role").and_then(Value::as_str) == Some("inbox");
	let named = |folder: &&Value| {
		folder.get("parentId").is_none_or(Value::is_null)
			&& folder
				.get("name")
				.and_then(Value::as_str)
				.is_some_and(|name| name.eq_ignore_ascii_case("inbox"))
	};
	let inbox = list
		.iter()
		.find(role)
		.or_else(|| list.iter().find(named))
		.and_then(|folder| folder.get("id")?.as_str())
		.ok_or("The account has no inbox")?;
	let sort = json!([{ "property": "receivedAt", "isAscending": false }]);
	let mut calls = vec![
		json!(["Email/query", { "accountId": account, "filter": { "inMailbox": inbox }, "sort": sort, "limit": 1 }, "top"]),
		json!(["Email/get", {
			"accountId": account,
			"#ids": { "resultOf": "top", "name": "Email/query", "path": "/ids" },
			"properties": ["receivedAt"]
		}, "newest"]),
	];
	if let Some(since) = since {
		calls.push(json!(["Email/query", {
			"accountId": account,
			"filter": { "inMailbox": inbox, "notKeyword": "$seen", "after": stamp(since) },
			"sort": sort,
			"limit": 10,
			"calculateTotal": true
		}, "unseen"]));
		calls.push(json!(["Email/get", {
			"accountId": account,
			"#ids": { "resultOf": "unseen", "name": "Email/query", "path": "/ids" },
			"properties": ["receivedAt", "from", "subject"]
		}, "latest"]));
	}
	let responses = call(jmap, password, &opened, Value::Array(calls)).await?;
	if answer(&responses, "Email/get", "newest").is_none() {
		return Err("The JMAP server did not answer the check for new mail".to_string());
	}
	Ok(read_fresh(&responses, since.is_some()))
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn converts_dates_both_ways() {
		assert_eq!(seconds("1970-01-01T00:00:00Z"), Some(0));
		assert_eq!(seconds("2026-12-30T08:15:30Z"), Some(1_798_618_530));
		assert_eq!(
			seconds("2026-12-30T09:15:30.250+01:00"),
			Some(1_798_618_530)
		);
		assert_eq!(seconds("2024-02-29T23:59:59-02:30"), Some(1_709_260_199));
		assert_eq!(seconds("yesterday"), None);
		assert_eq!(stamp(0), "1970-01-01T00:00:00Z");
		assert_eq!(stamp(1_798_618_530), "2026-12-30T08:15:30Z");
		assert_eq!(stamp(1_709_260_199), "2024-03-01T02:29:59Z");
		for value in [1u32, 951_782_400, 1_709_251_199, 4_102_444_800] {
			assert_eq!(seconds(&stamp(value)), Some(value));
		}
	}

	#[test]
	fn reads_new_mail_from_the_answers() {
		let responses: Vec<Value> = serde_json::from_str(
			r#"[
				["Email/query", {"ids": ["m9"]}, "top"],
				["Email/get", {"list": [{"id": "m9", "receivedAt": "2026-12-30T08:15:30Z"}]}, "newest"],
				["Email/query", {"ids": ["m9", "m8"], "total": 7}, "unseen"],
				["Email/get", {"list": [
					{"id": "m8", "receivedAt": "2026-12-30T08:00:00Z", "from": [{"name": "Old", "email": "old@example.com"}], "subject": "Earlier"},
					{"id": "m9", "receivedAt": "2026-12-30T08:15:30Z", "from": [{"name": null, "email": "ana@example.com"}], "subject": "Hello\u0007 there"}
				]}, "latest"]
			]"#,
		)
		.unwrap();
		assert_eq!(
			read_fresh(&responses, true),
			Fresh {
				marker: Some(1_798_618_531),
				count: 7,
				from: Some("ana@example.com".to_string()),
				subject: Some("Hello there".to_string()),
			}
		);
		assert_eq!(
			read_fresh(&responses, false),
			Fresh {
				marker: Some(1_798_618_531),
				..Fresh::default()
			}
		);
		let empty: Vec<Value> = serde_json::from_str(
			r#"[["Email/query", {"ids": []}, "top"], ["Email/get", {"list": []}, "newest"]]"#,
		)
		.unwrap();
		assert_eq!(read_fresh(&empty, false).marker, Some(1));
	}
}
