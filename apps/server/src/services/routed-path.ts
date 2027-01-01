function routedSegment(segment: string): string {
	if (!segment.includes("%")) return segment;

	try {
		const decoded = decodeURIComponent(segment);
		return decoded.includes("/") ? segment : decoded;
	} catch {
		return segment;
	}
}

export function routedPath(request: Request): string {
	return `/${new URL(request.url).pathname.split("/").filter(Boolean).map(routedSegment).join("/")}`;
}
