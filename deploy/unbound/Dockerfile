FROM alpine:3.23

RUN apk add --no-cache unbound drill \
	&& mkdir -p /var/lib/unbound /etc/unbound/conf.d \
	&& chown unbound:unbound /var/lib/unbound

COPY unbound.conf /etc/unbound/unbound.conf
COPY start.sh /usr/local/bin/start-unbound

EXPOSE 53/udp 53/tcp

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD drill -Q @127.0.0.1 localhost. A || exit 1

CMD ["sh", "/usr/local/bin/start-unbound"]
