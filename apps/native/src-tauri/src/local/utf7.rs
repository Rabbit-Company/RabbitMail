use base64::Engine;
use base64::engine::general_purpose::STANDARD_NO_PAD;

pub fn decode(value: &str) -> String {
	let mut output = String::new();
	let mut rest = value;

	while let Some(start) = rest.find('&') {
		output.push_str(&rest[..start]);
		let after = &rest[start + 1..];
		let Some(end) = after.find('-') else {
			output.push_str(&rest[start..]);
			return output;
		};
		let encoded = &after[..end];

		if encoded.is_empty() {
			output.push('&');
		} else {
			let decoded = STANDARD_NO_PAD
				.decode(encoded.replace(',', "/"))
				.ok()
				.filter(|bytes| bytes.len() % 2 == 0)
				.and_then(|bytes| {
					let units: Vec<u16> = bytes
						.as_chunks::<2>()
						.0
						.iter()
						.map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
						.collect();
					String::from_utf16(&units).ok()
				});
			match decoded {
				Some(text) => output.push_str(&text),
				None => output.push_str(&rest[start..start + end + 2]),
			}
		}

		rest = &after[end + 1..];
	}

	output.push_str(rest);
	output
}

pub fn encode(value: &str) -> String {
	let mut output = String::new();
	let mut pending: Vec<u16> = Vec::new();

	let flush = |pending: &mut Vec<u16>, output: &mut String| {
		if pending.is_empty() {
			return;
		}
		let bytes: Vec<u8> = pending.iter().flat_map(|unit| unit.to_be_bytes()).collect();
		output.push('&');
		output.push_str(&STANDARD_NO_PAD.encode(bytes).replace('/', ","));
		output.push('-');
		pending.clear();
	};

	for character in value.chars() {
		if (' '..='~').contains(&character) {
			flush(&mut pending, &mut output);
			if character == '&' {
				output.push_str("&-");
			} else {
				output.push(character);
			}
		} else {
			let mut units = [0u16; 2];
			pending.extend_from_slice(character.encode_utf16(&mut units));
		}
	}

	flush(&mut pending, &mut output);
	output
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn round_trips_folder_names() {
		for (raw, text) in [
			("INBOX", "INBOX"),
			("Sent &- Archive", "Sent & Archive"),
			("&AMk-l&AOk-ments envoy&AOk-s", "Éléments envoyés"),
			("&ZeVnLIqe-", "日本語"),
			("Po&AWE-ta", "Pošta"),
		] {
			assert_eq!(decode(raw), text);
			assert_eq!(encode(text), raw);
		}
	}

	#[test]
	fn keeps_broken_sequences() {
		assert_eq!(decode("A&B"), "A&B");
	}
}
