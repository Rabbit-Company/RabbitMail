#!/bin/sh
set -eu

key=/var/lib/unbound/root.key
forward=/etc/unbound/conf.d/forward.conf

rm -f "$forward"
if [ -n "${UNBOUND_FORWARD_ADDR:-}" ]; then
	case "$UNBOUND_FORWARD_ADDR" in
		*[!0-9.]*)
			echo "UNBOUND_FORWARD_ADDR must be an IPv4 address" >&2
			exit 1
			;;
	esac
	printf 'forward-zone:\n\tname: "."\n\tforward-addr: %s\n' "$UNBOUND_FORWARD_ADDR" > "$forward"
fi

unbound-anchor -a "$key" || true
if [ ! -s "$key" ]; then
	echo "The DNSSEC root key could not be created" >&2
	exit 1
fi
chown -R unbound:unbound /var/lib/unbound

unbound-checkconf /etc/unbound/unbound.conf
exec unbound -d -c /etc/unbound/unbound.conf
