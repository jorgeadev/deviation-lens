// "Download not working?" checks, shared by the panel and the settings page. Nothing here asks for permissions or
// changes settings, except resetDownloadSettings(). The report leaves out image links, which carry access tokens.
(() => {
	const STATUS_LABEL = { ok: "OK", warn: "Warning", err: "Problem", info: "Info" };

	// Where people who do not use GitHub can get help: email, or the Support tab of the store listing.
	const SUPPORT_EMAIL = "deviationlens@gmail.com";
	const STORE_SUPPORT_URL = "https://chromewebstore.google.com/detail/deviation-lens/gkcejfnaghdbhhggjndkhpnfajnfpigc/support";
	const ISSUES_URL = "https://github.com/jorgeadev/deviation-lens/issues/new?template=bug_report.yml";

	// Email apps cut long mailto links, so the report is trimmed well below the usual limits.
	function emailUrl(reportText) {
		const subject = `Deviation Lens ${chrome.runtime.getManifest().version}: download problem`;
		const body = `What happened (for example: I pressed Download best and nothing was saved):\n\n\n---\n${String(reportText || "").slice(0, 1500)}`;
		return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
	}

	function withTimeout(promise, ms, fallback) {
		return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(fallback), ms))]);
	}

	function browserVersion() {
		const brands = navigator.userAgentData?.brands || [];
		const named = brands.find((b) => !/not.?a.?brand|chromium/i.test(b.brand)) || brands.find((b) => /chromium/i.test(b.brand));
		if (named) return `${named.brand} ${named.version}`;
		const m = /Chrome\/([\d.]+)/.exec(navigator.userAgent);
		return m ? `Chrome ${m[1]}` : "unknown browser";
	}

	async function checkWorker() {
		const reply = await withTimeout(
			chrome.runtime.sendMessage({ type: "DA_ACTIVE_BATCH" }).catch(() => null),
			3000,
			null,
		);
		if (reply) return { label: "Extension background", status: "ok", detail: "Responding." };
		return {
			label: "Extension background",
			status: "err",
			detail: "Not responding. Restart Chrome, or turn the extension off and on in chrome://extensions.",
		};
	}

	async function checkSaveLocation() {
		const label = "Save location";
		const { saveMode, folderName } = await chrome.storage.local.get(["saveMode", "folderName"]);
		if (!saveMode) return { label, status: "ok", detail: "Not chosen yet. You will be asked at the next download." };
		if (saveMode === "default") return { label, status: "ok", detail: "Downloads folder, in a DeviantArt subfolder." };
		if (saveMode === "ask") return { label, status: "ok", detail: "Ask every time. Closing the Save As dialog cancels that file." };
		const handle = await globalThis.DeviationLens.folder.getFolderHandle();
		if (!handle) return { label, status: "err", detail: "Set to a custom folder, but no folder is connected. Choose the save location again." };
		let permission = "prompt";
		try {
			permission = await handle.queryPermission({ mode: "readwrite" });
		} catch (_e) {}
		if (permission !== "granted")
			return { label, status: "warn", detail: `Folder “${handle.name || folderName}”: Chrome will ask for access again at the next download.` };
		try {
			for await (const _name of handle.keys()) break;
		} catch (e) {
			if (e?.name === "NotFoundError")
				return { label, status: "err", detail: `Folder “${handle.name}” was moved or deleted. Choose the save location again.` };
			return { label, status: "err", detail: `Folder “${handle.name}” cannot be read: ${e?.message || e}` };
		}
		return { label, status: "ok", detail: `Folder “${handle.name}”, access granted.` };
	}

	// Only downloads started by this extension, newest first.
	async function checkRecentDownloads() {
		const label = "Recent downloads";
		let items = [];
		try {
			items = (await chrome.downloads.search({ orderBy: ["-startTime"], limit: 200 }))
				.filter((d) => d.byExtensionId === chrome.runtime.id)
				.slice(0, 20);
		} catch (_e) {
			return { label, status: "info", detail: "Could not read the download list." };
		}
		if (!items.length) return { label, status: "info", detail: "No downloads from Deviation Lens in this browser profile yet." };
		const failed = items.filter((d) => d.state === "interrupted" && d.error !== "USER_CANCELED");
		const complete = items.filter((d) => d.state === "complete").length;
		if (!failed.length) return { label, status: "ok", detail: `${complete} of the last ${items.length} finished.` };
		const latest = globalThis.DeviationLens.downloadErrors.describeInterrupt(failed[0].error);
		return {
			label,
			status: failed.length === items.length ? "err" : "warn",
			detail: `${failed.length} of the last ${items.length} failed. Latest: ${latest.message}`,
		};
	}

	async function checkStuckBatches() {
		const label = "Downloads in progress";
		const all = await chrome.storage.session.get(null);
		const open = Object.entries(all)
			.filter(([key, st]) => key.startsWith("batch:") && !st.finished)
			.map(([, st]) => st);
		if (!open.length) return { label, status: "ok", detail: "None waiting." };
		const old = open.filter((st) => Date.now() - (st.createdAt || 0) > 10 * 60 * 1000);
		if (old.length)
			return {
				label,
				status: "warn",
				detail: `${old.length} download batch(es) started over 10 minutes ago and are not finished. Reset download settings clears them.`,
			};
		return { label, status: "ok", detail: `${open.length} batch(es) running.` };
	}

	// Page checks need the panel's state: the tab it scanned, when, and one image from the list.
	async function checkPage(page) {
		const out = [];
		if (!page || typeof page.tabId !== "number") return out;
		const ping = await withTimeout(
			chrome.tabs.sendMessage(page.tabId, { type: "DA_PING" }).catch(() => null),
			3000,
			null,
		);
		out.push(
			ping?.ok
				? { label: "Page connection", status: "ok", detail: "The panel can reach the page." }
				: {
						label: "Page connection",
						status: "err",
						detail: "The panel cannot reach the page. Reload the DeviantArt tab, then press Rescan.",
					},
		);
		if (!page.imageCount) {
			out.push({ label: "Images found", status: "warn", detail: "No images in the list. Press Rescan, or Reveal full on an artwork page." });
			return out;
		}
		out.push({ label: "Images found", status: "ok", detail: `${page.imageCount} in the list.` });
		if (page.scannedAt) {
			const minutes = Math.round((Date.now() - page.scannedAt) / 60000);
			out.push({
				label: "Scan age",
				status: minutes > 10 ? "info" : "ok",
				detail: minutes > 10 ? `${minutes} minutes old. Links are renewed automatically before downloading.` : `${minutes} minute(s) old.`,
			});
		}
		if (page.sampleUrl) {
			const probe = await withTimeout(
				chrome.runtime.sendMessage({ type: "DA_PROBE", url: page.sampleUrl }).catch(() => null),
				16000,
				null,
			);
			if (!probe) out.push({ label: "Image server", status: "warn", detail: "No answer within 16 seconds. Check your connection." });
			else if (probe.ok) out.push({ label: "Image server", status: "ok", detail: `First image is reachable (HTTP ${probe.status}).` });
			else if (probe.status) {
				const r = globalThis.DeviationLens.downloadErrors.describeHttp(probe.status);
				out.push({ label: "Image server", status: r.kind === "link" ? "warn" : "err", detail: r.message });
			} else out.push({ label: "Image server", status: "err", detail: `Could not reach it: ${probe.error || "network error"}.` });
		}
		return out;
	}

	async function run(page) {
		const settle = (p, label) => p.catch((e) => ({ label, status: "err", detail: `Check failed: ${e?.message || e}` }));
		const results = await Promise.all([
			settle(checkWorker(), "Extension background"),
			settle(checkSaveLocation(), "Save location"),
			settle(checkStuckBatches(), "Downloads in progress"),
			settle(checkRecentDownloads(), "Recent downloads"),
			checkPage(page).catch(() => []),
		]);
		const info = { label: "Version", status: "info", detail: `Deviation Lens ${chrome.runtime.getManifest().version}, ${browserVersion()}` };
		return [info, ...results.flat()];
	}

	function report(checks, page) {
		const lines = [`Deviation Lens download check, ${new Date().toISOString()}`];
		if (page?.pageUrl) {
			try {
				const u = new URL(page.pageUrl);
				lines.push(`Page: ${u.origin}${u.pathname}`);
			} catch (_e) {}
		}
		for (const c of checks) lines.push(`[${STATUS_LABEL[c.status] || c.status}] ${c.label}: ${c.detail}`);
		return lines.join("\n");
	}

	// Back to a new install's download state: the location question comes back, and nothing stays queued.
	async function resetDownloadSettings() {
		await chrome.storage.local.remove(["saveMode", "folderName"]);
		await globalThis.DeviationLens.folder.setFolderHandle(undefined);
		const session = await chrome.storage.session.get(null);
		const keys = Object.keys(session).filter((k) => k.startsWith("batch:") || k.startsWith("pendingDownload:"));
		if (keys.length) await chrome.storage.session.remove(keys);
	}

	globalThis.DeviationLens = globalThis.DeviationLens || {};
	globalThis.DeviationLens.diagnostics = {
		run,
		report,
		resetDownloadSettings,
		emailUrl,
		STATUS_LABEL,
		SUPPORT_EMAIL,
		STORE_SUPPORT_URL,
		ISSUES_URL,
	};
})();
