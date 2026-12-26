use super::account::{Security, valid_email, valid_host};
use serde::Serialize;
use std::time::Duration;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
	pub host: String,
	pub port: u16,
	pub security: Security,
	pub username: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
	pub imap: Endpoint,
	pub smtp: Endpoint,
	pub source: String,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub oauth: Option<String>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub note: Option<String>,
}

struct Known {
	domains: &'static [&'static str],
	imap: (&'static str, u16, Security, bool),
	smtp: (&'static str, u16, Security),
	oauth: Option<&'static str>,
	note: Option<&'static str>,
}

const KNOWN: &[Known] = &[
	Known {
		domains: &["gmail.com", "googlemail.com"],
		imap: ("imap.gmail.com", 993, Security::Tls, false),
		smtp: ("smtp.gmail.com", 465, Security::Tls),
		oauth: Some("google"),
		note: Some(
			"Gmail needs an app password, which Google offers once two-step verification is on.",
		),
	},
	Known {
		domains: &[
			"outlook.com",
			"hotmail.com",
			"live.com",
			"msn.com",
			"outlook.de",
			"hotmail.de",
			"hotmail.co.uk",
			"live.de",
		],
		imap: ("outlook.office365.com", 993, Security::Tls, false),
		smtp: ("smtp-mail.outlook.com", 587, Security::Starttls),
		oauth: Some("microsoft"),
		note: Some("Outlook.com accepts only Microsoft sign-in, not a password."),
	},
	Known {
		domains: &["icloud.com", "me.com", "mac.com"],
		imap: ("imap.mail.me.com", 993, Security::Tls, true),
		smtp: ("smtp.mail.me.com", 587, Security::Starttls),
		oauth: None,
		note: Some("iCloud needs an app-specific password from your Apple Account settings."),
	},
	Known {
		domains: &["yahoo.com", "ymail.com", "rocketmail.com"],
		imap: ("imap.mail.yahoo.com", 993, Security::Tls, false),
		smtp: ("smtp.mail.yahoo.com", 465, Security::Tls),
		oauth: None,
		note: Some("Yahoo needs an app password from your account security settings."),
	},
	Known {
		domains: &["aol.com"],
		imap: ("imap.aol.com", 993, Security::Tls, false),
		smtp: ("smtp.aol.com", 465, Security::Tls),
		oauth: None,
		note: Some("AOL needs an app password from your account security settings."),
	},
	Known {
		domains: &["fastmail.com", "fastmail.fm"],
		imap: ("imap.fastmail.com", 993, Security::Tls, false),
		smtp: ("smtp.fastmail.com", 465, Security::Tls),
		oauth: None,
		note: Some("Fastmail needs an app password from Settings, Privacy and Security."),
	},
	Known {
		domains: &["gmx.net", "gmx.de", "gmx.at", "gmx.ch", "gmx.com"],
		imap: ("imap.gmx.net", 993, Security::Tls, false),
		smtp: ("mail.gmx.net", 587, Security::Starttls),
		oauth: None,
		note: None,
	},
	Known {
		domains: &["web.de"],
		imap: ("imap.web.de", 993, Security::Tls, false),
		smtp: ("smtp.web.de", 587, Security::Starttls),
		oauth: None,
		note: None,
	},
	Known {
		domains: &["mailbox.org"],
		imap: ("imap.mailbox.org", 993, Security::Tls, false),
		smtp: ("smtp.mailbox.org", 465, Security::Tls),
		oauth: None,
		note: None,
	},
	Known {
		domains: &["posteo.de", "posteo.net", "posteo.org", "posteo.eu"],
		imap: ("posteo.de", 993, Security::Tls, false),
		smtp: ("posteo.de", 465, Security::Tls),
		oauth: None,
		note: None,
	},
	Known {
		domains: &["zoho.com", "zohomail.com", "zohomail.eu"],
		imap: ("imap.zoho.com", 993, Security::Tls, false),
		smtp: ("smtp.zoho.com", 465, Security::Tls),
		oauth: None,
		note: None,
	},
	Known {
		domains: &["yandex.com", "yandex.ru"],
		imap: ("imap.yandex.com", 993, Security::Tls, false),
		smtp: ("smtp.yandex.com", 465, Security::Tls),
		oauth: None,
		note: Some("Yandex needs an app password."),
	},
	Known {
		domains: &["proton.me", "protonmail.com", "protonmail.ch", "pm.me"],
		imap: ("127.0.0.1", 1143, Security::Starttls, false),
		smtp: ("127.0.0.1", 1025, Security::Starttls),
		oauth: None,
		note: Some(
			"Proton Mail works through Proton Mail Bridge on this computer. Use the password Bridge shows, and trust its certificate when asked.",
		),
	},
];

fn domain_of(email: &str) -> Option<String> {
	email
		.rsplit_once('@')
		.map(|(_, domain)| domain.to_ascii_lowercase())
}

fn local_part(email: &str) -> String {
	email
		.rsplit_once('@')
		.map(|(local, _)| local.to_string())
		.unwrap_or_default()
}

fn known(email: &str) -> Option<Suggestion> {
	let domain = domain_of(email)?;
	let entry = KNOWN
		.iter()
		.find(|entry| entry.domains.contains(&domain.as_str()))?;
	let imap_user = if entry.imap.3 {
		local_part(email)
	} else {
		email.to_string()
	};
	Some(Suggestion {
		imap: Endpoint {
			host: entry.imap.0.to_string(),
			port: entry.imap.1,
			security: entry.imap.2,
			username: imap_user,
		},
		smtp: Endpoint {
			host: entry.smtp.0.to_string(),
			port: entry.smtp.1,
			security: entry.smtp.2,
			username: email.to_string(),
		},
		source: "known".to_string(),
		oauth: entry.oauth.map(str::to_string),
		note: entry.note.map(str::to_string),
	})
}

fn tag<'a>(text: &'a str, name: &str) -> Option<&'a str> {
	let open = format!("<{name}>");
	let close = format!("</{name}>");
	let start = text.find(&open)? + open.len();
	let end = text[start..].find(&close)? + start;
	Some(text[start..end].trim())
}

fn blocks<'a>(text: &'a str, name: &str, kind: &str) -> Vec<&'a str> {
	let close = format!("</{name}>");
	let mut found = Vec::new();
	let mut rest = text;
	while let Some(start) = rest.find(&format!("<{name}")) {
		let after = &rest[start..];
		let Some(head_end) = after.find('>') else {
			break;
		};
		let head = &after[..head_end];
		let Some(end) = after.find(&close) else { break };
		if head.contains(&format!("type=\"{kind}\"")) {
			found.push(&after[head_end + 1..end]);
		}
		rest = &after[end + close.len()..];
	}
	found
}

fn endpoint(block: &str, email: &str, domain: &str) -> Option<Endpoint> {
	let host = tag(block, "hostname")?.to_ascii_lowercase();
	let port: u16 = tag(block, "port")?.parse().ok()?;
	let security = match tag(block, "socketType")? {
		"SSL" => Security::Tls,
		"STARTTLS" => Security::Starttls,
		_ => return None,
	};
	let username = tag(block, "username")
		.unwrap_or("%EMAILADDRESS%")
		.replace("%EMAILADDRESS%", email)
		.replace("%EMAILLOCALPART%", &local_part(email))
		.replace("%EMAILDOMAIN%", domain);
	if !valid_host(&host) || port == 0 || username.is_empty() {
		return None;
	}
	Some(Endpoint {
		host,
		port,
		security,
		username,
	})
}

pub fn parse_autoconfig(xml: &str, email: &str) -> Option<Suggestion> {
	let domain = domain_of(email)?;
	let imap = blocks(xml, "incomingServer", "imap")
		.into_iter()
		.find_map(|block| endpoint(block, email, &domain))?;
	let smtp = blocks(xml, "outgoingServer", "smtp")
		.into_iter()
		.find_map(|block| endpoint(block, email, &domain))?;
	Some(Suggestion {
		imap,
		smtp,
		source: "autoconfig".to_string(),
		oauth: None,
		note: None,
	})
}

async fn reachable(host: &str, port: u16) -> bool {
	tokio::time::timeout(
		Duration::from_secs(4),
		tokio::net::TcpStream::connect((host, port)),
	)
	.await
	.is_ok_and(|result| result.is_ok())
}

async fn guess(email: &str) -> Option<Suggestion> {
	let domain = domain_of(email)?;
	let mut imap = None;
	for (host, port, security) in [
		(format!("imap.{domain}"), 993, Security::Tls),
		(format!("mail.{domain}"), 993, Security::Tls),
		(domain.clone(), 993, Security::Tls),
		(format!("imap.{domain}"), 143, Security::Starttls),
		(format!("mail.{domain}"), 143, Security::Starttls),
	] {
		if reachable(&host, port).await {
			imap = Some(Endpoint {
				host,
				port,
				security,
				username: email.to_string(),
			});
			break;
		}
	}
	let mut smtp = None;
	for (host, port, security) in [
		(format!("smtp.{domain}"), 465, Security::Tls),
		(format!("mail.{domain}"), 465, Security::Tls),
		(format!("smtp.{domain}"), 587, Security::Starttls),
		(format!("mail.{domain}"), 587, Security::Starttls),
		(domain.clone(), 465, Security::Tls),
		(domain.clone(), 587, Security::Starttls),
	] {
		if reachable(&host, port).await {
			smtp = Some(Endpoint {
				host,
				port,
				security,
				username: email.to_string(),
			});
			break;
		}
	}
	Some(Suggestion {
		imap: imap?,
		smtp: smtp?,
		source: "guess".to_string(),
		oauth: None,
		note: None,
	})
}

pub async fn discover(email: &str) -> Result<Option<Suggestion>, String> {
	let email = email.trim();
	if !valid_email(email) {
		return Err("The email address is invalid".to_string());
	}
	if let Some(found) = known(email) {
		return Ok(Some(found));
	}
	let domain = domain_of(email).unwrap_or_default();
	for (host, path) in [
		(
			format!("autoconfig.{domain}"),
			"/mail/config-v1.1.xml".to_string(),
		),
		(
			domain.clone(),
			"/.well-known/autoconfig/mail/config-v1.1.xml".to_string(),
		),
	] {
		if let Ok(response) =
			super::http::request("GET", &format!("https://{host}{path}"), None, "").await
			&& response.status == 200
			&& let Some(found) = parse_autoconfig(&response.body, email)
		{
			return Ok(Some(found));
		}
	}
	Ok(guess(email).await)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn knows_common_providers() {
		let gmail = known("ana@gmail.com").unwrap();
		assert_eq!(gmail.imap.host, "imap.gmail.com");
		assert_eq!(gmail.oauth.as_deref(), Some("google"));
		let icloud = known("ana@icloud.com").unwrap();
		assert_eq!(icloud.imap.username, "ana");
		assert_eq!(icloud.smtp.username, "ana@icloud.com");
		assert!(known("ana@example.com").is_none());
	}

	#[test]
	fn reads_autoconfig_files() {
		let xml = r#"<?xml version="1.0"?>
<clientConfig version="1.1"><emailProvider id="example.com">
<incomingServer type="pop3"><hostname>pop.example.com</hostname><port>995</port><socketType>SSL</socketType></incomingServer>
<incomingServer type="imap"><hostname>IMAP.example.com</hostname><port>993</port><socketType>SSL</socketType><username>%EMAILLOCALPART%</username></incomingServer>
<outgoingServer type="smtp"><hostname>smtp.example.com</hostname><port>25</port><socketType>plain</socketType></outgoingServer>
<outgoingServer type="smtp"><hostname>smtp.example.com</hostname><port>587</port><socketType>STARTTLS</socketType><username>%EMAILADDRESS%</username></outgoingServer>
</emailProvider></clientConfig>"#;
		let found = parse_autoconfig(xml, "ana@example.com").unwrap();
		assert_eq!(
			found.imap,
			Endpoint {
				host: "imap.example.com".into(),
				port: 993,
				security: Security::Tls,
				username: "ana".into()
			}
		);
		assert_eq!(
			found.smtp,
			Endpoint {
				host: "smtp.example.com".into(),
				port: 587,
				security: Security::Starttls,
				username: "ana@example.com".into()
			}
		);
	}
}
