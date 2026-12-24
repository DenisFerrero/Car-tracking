/**
 * Runs a work on each item, one after the other: one that fails doesn't stop the next ones. The
 * first error is thrown at the end.
 */
export async function eachOf<T> (items: Iterable<T>, work: (item: T) => Promise<unknown>): Promise<void> {
	const errors: unknown[] = [];
	for (const item of items) {
		try {
			await work(item);
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length > 0) throw errors[0];
}
