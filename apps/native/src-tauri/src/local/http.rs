use super::tls;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::Url;

pub struct Response {
	pub status: u16,
	pub headers: Vec<(String, String)>,
	pub body: String,
	pub bytes: Vec<u8>,
}

impl Response {
	pub fn header(&self, name: &str) -> Option<&str> {
		self
			.headers
			.iter()
			.find(|(key, _)| key.eq_ignore_ascii_case(name))
			.map(|(_, value)| value.as_str())
	}
}

pub struct Request<'a> {
	pub method: &'a str,
	pub url: &'a Url,
	pub headers: &'a [(&'a str, String)],
	pub body: &'a [u8],
	pub limit: u64,
	pub pinned: Option<&'a str>,
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
	haystack
		.windows(needle.len())
		.position(|window| window == needle)
}

fn dechunk(mut content: &[u8]) -> Vec<u8> {
	let mut output = Vec::new();
	while let Some(line) = find(content, b"\r\n") {
		let size = std::str::from_utf8(&content[..line])
			.ok()
			.and_then(|text| usize::from_str_radix(text.split(';').next().unwrap_or("").trim(), 16).ok());
		let Some(size) = size else { break };
		let after = &content[line + 2..];
		if size == 0 || after.len() < size {
			break;
		}
		output.extend_from_slice(&after[..size]);
		content = after[size..]
			.strip_prefix(b"\r\n")
			.unwrap_or(&after[size..]);
	}
	output
}

pub fn parse(raw: &[u8]) -> Result<Response, String> {
	let split = find(raw, b"\r\n\r\n").ok_or("The server sent an unexpected answer")?;
	let head = String::from_utf8_lossy(&raw[..split]);
	let content = &raw[split + 4..];
	let mut lines = head.split("\r\n");
	let status = lines
		.next()
		.and_then(|line| line.split_whitespace().nth(1))
		.and_then(|code| code.parse().ok())
		.ok_or("The server sent an unexpected answer")?;
	let headers: Vec<(String, String)> = lines
		.filter_map(|line| line.split_once(':'))
		.map(|(key, value)| (key.trim().to_string(), value.trim().to_string()))
		.collect();
	let chunked = headers.iter().any(|(key, value)| {
		key.eq_ignore_ascii_case("transfer-encoding") && value.to_ascii_lowercase().contains("chunked")
	});
	let body = if chunked {
		dechunk(content)
	} else {
		content.to_vec()
	};
	Ok(Response {
		status,
		headers,
		body: String::from_utf8_lossy(&body).to_string(),
		bytes: body,
	})
}

pub fn complete(raw: &[u8]) -> bool {
	let Some(split) = find(raw, b"\r\n\r\n") else {
		return false;
	};
	let head = String::from_utf8_lossy(&raw[..split]).to_ascii_lowercase();
	let content = &raw[split + 4..];
	if head
		.lines()
		.any(|line| line.starts_with("transfer-encoding:") && line.contains("chunked"))
	{
		return content.ends_with(b"0\r\n\r\n");
	}
	let length = head
		.lines()
		.find_map(|line| line.strip_prefix("content-length:"))
		.and_then(|value| value.trim().parse::<usize>().ok());
	match length {
		Some(length) => content.len() >= length,
		None => {
			head.starts_with("http/1.1 204")
				|| head.starts_with("http/1.1 304")
				|| head.starts_with("http/1.0 204")
		}
	}
}

fn clean(value: &str) -> bool {
	!value
		.bytes()
		.any(|byte| byte == b'\r' || byte == b'\n' || byte == 0)
}

pub async fn send(request: Request<'_>) -> Result<Response, String> {
	let url = request.url;
	if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
		return Err("Only secure addresses can be used".to_string());
	}
	if !request.method.bytes().all(|byte| byte.is_ascii_uppercase())
		|| request
			.headers
			.iter()
			.any(|(key, value)| !clean(key) || !clean(value))
	{
		return Err("The request is invalid".to_string());
	}
	let host = url
		.host_str()
		.ok_or("The address is invalid")?
		.trim_start_matches('[')
		.trim_end_matches(']')
		.to_string();
	let port = url.port_or_known_default().unwrap_or(443);
	let path = match url.query() {
		Some(query) => format!("{}?{query}", url.path()),
		None => url.path().to_string(),
	};
	let authority = match url.port() {
		Some(port) => format!("{}:{port}", url.host_str().unwrap_or(&host)),
		None => url.host_str().unwrap_or(&host).to_string(),
	};
	let tcp = tls::tcp(&host, port).await?;
	let mut stream = tls::upgrade(tcp, &host, request.pinned).await?;
	let mut head = format!(
		"{} {path} HTTP/1.1\r\nHost: {authority}\r\nUser-Agent: RabbitMail\r\nConnection: close\r\n",
		request.method
	);
	for (key, value) in request.headers {
		head.push_str(&format!("{key}: {value}\r\n"));
	}
	if !request.body.is_empty() || matches!(request.method, "POST" | "PUT") {
		head.push_str(&format!("Content-Length: {}\r\n", request.body.len()));
	}
	head.push_str("\r\n");
	let mut payload = head.into_bytes();
	payload.extend_from_slice(request.body);
	stream
		.write_all(&payload)
		.await
		.map_err(|error| error.to_string())?;
	let mut raw = Vec::new();
	let read = tokio::time::timeout(
		Duration::from_secs(30),
		AsyncReadExt::take(&mut stream, request.limit + 1).read_to_end(&mut raw),
	)
	.await
	.map_err(|_| format!("{host} took too long to answer"))?;
	if let Err(error) = read
		&& (error.kind() != std::io::ErrorKind::UnexpectedEof || !complete(&raw))
	{
		return Err(error.to_string());
	}
	if raw.len() as u64 > request.limit {
		return Err(format!("{host} sent too much data"));
	}
	parse(&raw)
}

pub async fn request(
	method: &str,
	address: &str,
	content_type: Option<&str>,
	body: &str,
) -> Result<Response, String> {
	let url = Url::parse(address).map_err(|_| "The address is invalid".to_string())?;
	let mut headers = vec![(
		"Accept",
		"application/json, application/xml, text/xml".to_string(),
	)];
	if let Some(kind) = content_type {
		headers.push(("Content-Type", kind.to_string()));
	}
	send(Request {
		method,
		url: &url,
		headers: &headers,
		body: body.as_bytes(),
		limit: 1024 * 1024,
		pinned: None,
	})
	.await
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn reads_plain_and_chunked_answers() {
		let plain = parse(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nETag: \"a1\"\r\n\r\nok").unwrap();
		assert_eq!((plain.status, plain.body.as_str()), (200, "ok"));
		assert_eq!(plain.bytes, b"ok");
		let binary = parse(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n\x99\x00\xff").unwrap();
		assert_eq!(binary.bytes, [0x99, 0x00, 0xff]);
		assert_eq!(plain.header("etag"), Some("\"a1\""));
		let chunked = parse(b"HTTP/1.1 404 Not Found\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nWiki\r\n5\r\npedia\r\n0\r\n\r\n").unwrap();
		assert_eq!((chunked.status, chunked.body.as_str()), (404, "Wikipedia"));
		let multibyte = parse(
			"HTTP/1.1 207 Multi-Status\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nšx\r\n0\r\n\r\n"
				.as_bytes(),
		)
		.unwrap();
		assert_eq!(multibyte.body, "šx");
	}

	#[test]
	fn knows_when_an_answer_is_complete() {
		assert!(complete(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"));
		assert!(!complete(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nok"));
		assert!(complete(
			b"HTTP/1.1 207 Multi-Status\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n"
		));
		assert!(!complete(
			b"HTTP/1.1 207 Multi-Status\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n"
		));
		assert!(!complete(b"HTTP/1.1 200 OK\r\n\r\nunknown length"));
		assert!(complete(b"HTTP/1.1 204 No Content\r\n\r\n"));
		assert!(!complete(b"HTTP/1.1 200 OK\r\nContent"));
	}
}
