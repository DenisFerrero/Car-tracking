/**
 * Body of a response of an external service, at most `maxBytes` once decompressed (fetch inflates
 * gzip by itself): a huge or endless answer is refused while it arrives, it can't fill the memory.
 */
export async function readBody (response: Response, maxBytes: number): Promise<Buffer> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	// Leaving the loop with an error cancels the download
	for await (const chunk of response.body ?? []) {
		size += chunk.length;
		if (size > maxBytes) throw new Error(`Response above ${maxBytes} bytes`);
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

export async function readJson (response: Response, maxBytes: number): Promise<unknown> {
	return JSON.parse((await readBody(response, maxBytes)).toString("utf8"));
}
