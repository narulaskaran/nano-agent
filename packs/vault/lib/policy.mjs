// Browser rules that only apply when the vault owns Chromium.

/** `site` is one saved host, or a list of them for a login that signs in on sibling hosts. */
export function hostMatchesSite(hostname, site) {
	const host = String(hostname ?? "").toLowerCase().replace(/\.$/, "");
	if (!host) return false;
	for (const item of Array.isArray(site) ? site : [site]) {
		const base = String(item ?? "").toLowerCase().replace(/\.$/, "");
		if (base && (host === base || host.endsWith(`.${base}`))) return true;
	}
	return false;
}

/** Every host a login may be used on. Entries saved before multi-host support have only `site`. */
export function loginSites(entry) {
	const list = Array.isArray(entry?.sites) && entry.sites.length ? entry.sites : [entry?.site];
	return [...new Set(list.filter(Boolean))];
}

export function navigationAllowed(raw, { top = false } = {}) {
	let url;
	try {
		url = new URL(raw);
	} catch {
		return false;
	}
	if (url.protocol === "http:" || url.protocol === "https:") return true;
	if (url.protocol === "about:") {
		if (url.href === "about:blank" || url.href.startsWith("about:blank#") || url.href.startsWith("about:blank?")) return true;
		if (!top && (url.href === "about:srcdoc" || url.href.startsWith("about:srcdoc"))) return true;
		return false;
	}
	return false;
}

/**
 * Login fill requires https on the saved site (or a subdomain).
 * `allowHttpLoopback` is read from the daemon environment at start and only
 * unlocks http on 127.0.0.1, for the fixture server. The nano user cannot set it.
 */
export function loginUrlAllowed(raw, site, { allowHttpLoopback = false } = {}) {
	let url;
	try {
		url = new URL(raw);
	} catch {
		return false;
	}
	if (url.username || url.password) return false;
	if (!hostMatchesSite(url.hostname, site)) return false;
	// Another port on the saved host can be another party's server.
	if (url.protocol === "https:") return url.port === "";
	return Boolean(allowHttpLoopback && url.protocol === "http:" && url.hostname === "127.0.0.1");
}

function urlMatchesSite(raw, site) {
	let url;
	try {
		url = new URL(raw);
	} catch {
		return false;
	}
	return hostMatchesSite(url.hostname, site);
}

export function evalAllowed(pageUrl, frameUrl, sites) {
	for (const site of sites) {
		if (urlMatchesSite(pageUrl, site) || urlMatchesSite(frameUrl, site)) return false;
	}
	return true;
}

export function normalizeSite(input) {
	let site = String(input ?? "").trim().toLowerCase();
	site = site.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.$/, "");
	if (!site || site.length > 253 || site.includes("..")) throw new Error("site must be a hostname");
	if (!/^[a-z0-9.-]+$/.test(site)) throw new Error("site must be a hostname");
	return site;
}

/** One or more hosts, separated by whitespace or commas. The first is the primary. */
export function normalizeSites(input) {
	const parts = String(input ?? "").split(/[\s,]+/).filter(Boolean);
	if (parts.length > 20) throw new Error("a login can list at most 20 sites");
	const sites = [...new Set(parts.map(normalizeSite))];
	if (sites.length === 0) throw new Error("site must be a hostname");
	return sites;
}

export function normalizeHostPin(input) {
	let pin = String(input ?? "").trim().toLowerCase();
	const wild = pin.startsWith("*.");
	if (wild) pin = pin.slice(2);
	pin = pin.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.$/, "");
	if (!pin || pin.includes("..") || pin.includes("*") || pin.includes("/")) throw new Error("host pin must be a hostname or an address");
	if (wild && pin) return `*.${pin}`;
	return pin;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function checkName(name) {
	if (!NAME.test(String(name ?? ""))) throw new Error("name must be letters, digits, dots, dashes or underscores");
	return String(name);
}
