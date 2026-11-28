import { Auth, hasCapability } from "./auth.ts";
import { realIo } from "./cli.ts";
import { Api } from "./http.ts";
import type { Io } from "./util.ts";

type Person = { names?: { displayName?: string }[]; phoneNumbers?: { value?: string; canonicalForm?: string }[]; emailAddresses?: { value?: string }[] };

/**
 * The owner's Google Contacts as names with their phone numbers and emails, read-only. Used to put names on message
 * senders. Undefined when Google is not connected or the token lacks a contacts scope.
 */
export async function loadGoogleContacts(signal: AbortSignal, io: Io = realIo()): Promise<{ name: string; handles: string[] }[] | undefined> {
	const scoped: Io = { ...io, fetch: (input, init) => io.fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal }) };
	const auth = new Auth(scoped);
	if (!auth.token() || !hasCapability(auth.grantedScopes(), "contacts.read")) return undefined;
	const api = new Api(scoped, auth);
	const people: { name: string; handles: string[] }[] = [];
	let pageToken: string | undefined;
	for (let page = 0; page < 20; page++) {
		const response = await api.get<{ connections?: Person[]; nextPageToken?: string }>("https://people.googleapis.com/v1/people/me/connections", {
			personFields: "names,phoneNumbers,emailAddresses", pageSize: 1000, pageToken,
		});
		for (const person of response.connections ?? []) {
			const name = person.names?.find((n) => n.displayName?.trim())?.displayName?.trim();
			if (!name) continue;
			const handles = [
				...(person.phoneNumbers ?? []).map((p) => p.canonicalForm || p.value),
				...(person.emailAddresses ?? []).map((e) => e.value),
			].filter((h): h is string => Boolean(h?.trim()));
			if (handles.length) people.push({ name: name.slice(0, 120), handles });
		}
		pageToken = response.nextPageToken;
		if (!pageToken) break;
	}
	return people;
}
