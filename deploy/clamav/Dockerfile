FROM clamav/clamav-debian:1.5

COPY clamd-limits.conf /tmp/clamd-limits.conf

RUN sed -i -E '/^#?[[:space:]]*(TCPSocket|TCPAddr|MaxThreads|MaxQueue|StreamMaxLength|MaxScanTime|MaxScanSize|MaxFileSize|MaxRecursion|MaxFiles|MaxEmbeddedPE|MaxHTMLNormalize|MaxHTMLNoTags|MaxScriptNormalize|MaxZipTypeRcg|MaxPartitions|MaxIconsPE|PCREMaxFileSize|AlertExceedsMax|AlertEncryptedArchive|ConcurrentDatabaseReload)([[:space:]]|$)/d' /etc/clamav/clamd.conf \
	&& cat /tmp/clamd-limits.conf >> /etc/clamav/clamd.conf \
	&& rm /tmp/clamd-limits.conf

EXPOSE 3310
