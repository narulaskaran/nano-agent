import assert from "node:assert/strict";
import { test } from "node:test";
import { fillLogin } from "../lib/login.mjs";
import { hostMatchesSite, loginSites, loginUrlAllowed, normalizeSites } from "../lib/policy.mjs";
import { getEntry, loadStore, publicEntry, upsertLogin } from "../lib/store.mjs";

const FAMILY = ["oldnavy.gap.com", "secure-oldnavy.gap.com", "gap.com", "secure-bananarepublic.gap.com", "secure-athleta.gap.com"];

test("exact host, configured sibling host, and subdomain all match; an unconfigured host does not", () => {
	const sites = ["oldnavy.gap.com", "secure-oldnavy.gap.com"];
	assert.equal(loginUrlAllowed("https://oldnavy.gap.com/login", sites), true, "exact");
	assert.equal(loginUrlAllowed("https://secure-oldnavy.gap.com/sign-in", sites), true, "configured sibling");
	assert.equal(loginUrlAllowed("https://account.secure-oldnavy.gap.com/sign-in", sites), true, "subdomain of a configured host");
	assert.equal(loginUrlAllowed("https://secure-athleta.gap.com/sign-in", sites), false, "sibling that is not configured");
	assert.equal(loginUrlAllowed("https://gap.com/", sites), false, "parent of a configured host");
	assert.equal(loginUrlAllowed("https://secure-oldnavy.gap.com.evil.example/", sites), false, "look-alike");
	assert.equal(loginUrlAllowed("http://secure-oldnavy.gap.com/", sites), false, "http");
	assert.equal(loginUrlAllowed("https://secure-oldnavy.gap.com:8443/", sites), false, "other port");
	assert.equal(hostMatchesSite("secure-oldnavy.gap.com", "oldnavy.gap.com"), false, "single string form is unchanged");
	assert.equal(loginUrlAllowed("https://oldnavy.gap.com/", "oldnavy.gap.com"), true, "single string form still works");
	assert.equal(loginUrlAllowed("https://oldnavy.gap.com/", []), false, "no sites matches nothing");
});

test("a login can save several hosts; an old single-site entry reads the same", () => {
	assert.deepEqual(normalizeSites("https://oldnavy.gap.com/x, secure-oldnavy.gap.com\nOLDNAVY.gap.com"), ["oldnavy.gap.com", "secure-oldnavy.gap.com"]);
	assert.throws(() => normalizeSites("  "), /hostname/);
	assert.throws(() => normalizeSites("bad host!"), /hostname/);

	let data = loadStore(mkdirEmpty());
	data = upsertLogin(data, { name: "EncoreRewards", site: FAMILY.join("\n"), username: "fixture@example.com", password: "fixture-password-1" });
	const entry = getEntry(data, "EncoreRewards");
	assert.equal(entry.site, "oldnavy.gap.com");
	assert.deepEqual(loginSites(entry), FAMILY);
	assert.deepEqual(publicEntry(entry).sites, FAMILY);
	assert.equal(publicEntry(entry).password, undefined);

	const legacy = { name: "old", kind: "login", site: "platform.example", username: "u", password: "fixture-password-2" };
	assert.deepEqual(loginSites(legacy), ["platform.example"]);
	assert.deepEqual(publicEntry(legacy).sites, ["platform.example"]);

	const kept = upsertLogin(data, { name: "EncoreRewards", site: "oldnavy.gap.com", username: "fixture@example.com", password: "" });
	assert.equal(getEntry(kept, "EncoreRewards").password, "fixture-password-1");
	assert.deepEqual(loginSites(getEntry(kept, "EncoreRewards")), ["oldnavy.gap.com"]);
});

function mkdirEmpty() {
	// loadStore reads a missing store as empty; no files are written.
	return "/nonexistent-nano-vault-test-dir";
}

/** A page with one frame, a password field and a submit button. Nothing real is typed anywhere. */
function fakePage(url) {
	const typed = [];
	let submitted = false;
	const loc = (count) => {
		const self = {
			count: async () => count(),
			first: () => self,
			nth: () => self,
			fill: async (value) => void typed.push(value),
			evaluate: async () => {},
			click: async () => void (submitted = true),
			press: async () => void (submitted = true),
			locator: () => loc(() => 0),
		};
		return self;
	};
	const frame = {
		url: () => url,
		locator: (selector) => loc(() => (submitted ? 0 : /password|autocomplete="username"/.test(selector) ? 1 : 0)),
		getByRole: () => loc(() => 1),
	};
	return {
		typed,
		url: () => url,
		title: async () => "Sign in",
		frames: () => [frame],
		mainFrame: () => frame,
		locator: () => loc(() => 0),
		waitForTimeout: async () => {},
	};
}

async function tryLogin(url, entry) {
	const page = fakePage(url);
	const out = await fillLogin({
		page,
		entry,
		allow: (u, site) => loginUrlAllowed(u, site),
		mark: async () => {},
		settle: async () => {},
	});
	return { page, out };
}

test("browser login fills on any configured host and refuses the rest", async () => {
	const multi = { name: "EncoreRewards", kind: "login", site: "oldnavy.gap.com", sites: ["oldnavy.gap.com", "secure-oldnavy.gap.com"], username: "fixture@example.com", password: "fixture-password-1" };
	for (const url of ["https://oldnavy.gap.com/", "https://secure-oldnavy.gap.com/sign-in", "https://id.secure-oldnavy.gap.com/sign-in"]) {
		const { page, out } = await tryLogin(url, multi);
		assert.match(out, /filled and submitted/, url);
		assert.ok(page.typed.includes("fixture-password-1"), url);
	}
	for (const url of ["https://secure-athleta.gap.com/sign-in", "https://gap.com/"]) {
		const page = fakePage(url);
		await assert.rejects(() => fillLogin({ page, entry: multi, allow: (u, s) => loginUrlAllowed(u, s), mark: async () => {}, settle: async () => {} }), /not the saved site/);
		assert.deepEqual(page.typed, [], "nothing is typed on a refused host");
	}
	// A saved-before-this-change entry has only `site` and keeps its old behaviour.
	const legacy = { name: "old", kind: "login", site: "oldnavy.gap.com", username: "fixture@example.com", password: "fixture-password-1" };
	assert.match((await tryLogin("https://oldnavy.gap.com/", legacy)).out, /filled and submitted/);
	await assert.rejects(() => tryLogin("https://secure-oldnavy.gap.com/", legacy), /not the saved site/);
});
