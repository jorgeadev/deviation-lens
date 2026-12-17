importScripts("lib/naming.js", "lib/folder.js", "lib/history.js", "lib/download-errors.js");

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function recordSaved(keys) {
	const { history } = globalThis.DeviationLens;
	if (!keys.some(Boolean)) return;
	try {
		await history.add(keys);
		chrome.runtime.sendMessage({ type: "DA_HISTORY_CHANGED" }).catch(() => {});
	} catch (_e) {}
}

const failure = ({ kind, message }) => ({ ok: false, error: message, kind });

async function writeToCustomFolder(item) {
	const { folder, downloadErrors } = globalThis.DeviationLens;
	const target = await folder.prepare();
	if (!target.ok) return { ...target, kind: "folder" };
	let res;
	try {
		res = await fetch(item.url, { credentials: "include" });
	} catch (_e) {
		return failure({ kind: "network", message: "Could not reach the image server. Check your connection and try again." });
	}
	if (!res.ok) return failure(downloadErrors.describeHttp(res.status));
	// Sign-in and error pages can answer an image URL with a 200 status.
	if (/^text\/html/i.test(res.headers.get("content-type") || ""))
		return failure({ kind: "link", message: "The server returned a web page instead of an image. Press Rescan, then download again." });
	try {
		const savedPath = await folder.writeBlob(target.handle, item.filename || "image", await res.blob());
		await recordSaved([item.meta?.historyKey]);
		return { ok: true, path: savedPath };
	} catch (e) {
		return failure(downloadErrors.describeFolderError(e));
	}
}

// Downloads are tracked by URL in session storage: the worker may restart while one is in progress,
// and the download's completion event can arrive before the download() callback does.
const pendingKey = (url) => `pendingDownload:${url}`;

async function trackDownload(url, info) {
	await chrome.storage.session.set({ [pendingKey(url)]: info });
}

async function untrackDownload(url) {
	await chrome.storage.session.remove(pendingKey(url));
}

// Chrome accepting a download does not mean it will succeed: an expired link fails afterwards, on the download itself.
// So a started download is "pending", and the batch counts it once downloads.onChanged reports how it ended.
async function downloadViaBrowser(item, ask, batchId) {
	const { naming, downloadErrors } = globalThis.DeviationLens;
	const full = naming.sanitizePath(`${item.folder || ""}/${item.filename || ""}`) || "image";
	await trackDownload(item.url, { kind: "file", historyKey: item.meta?.historyKey || "", batchId: batchId || "", item });
	return new Promise((resolve) => {
		chrome.downloads.download({ url: item.url, filename: full, conflictAction: "uniquify", saveAs: !!ask }, (id) => {
			const error = chrome.runtime.lastError?.message;
			if (error) {
				untrackDownload(item.url);
				resolve(failure(downloadErrors.describeStartError(error)));
			} else {
				resolve({ ok: true, id, pending: true });
			}
		});
	});
}

async function saveZip({ blobUrl, filename, ask }) {
	await trackDownload(blobUrl, { kind: "zip" });
	return new Promise((resolve) => {
		chrome.downloads.download({ url: blobUrl, filename, conflictAction: "uniquify", saveAs: !!ask }, () => {
			const error = chrome.runtime.lastError?.message;
			if (!error) {
				resolve({ ok: true });
				return;
			}
			untrackDownload(blobUrl);
			resolve({ ok: false, error, cancelled: /cancel/i.test(error) });
		});
	});
}

chrome.downloads.onChanged.addListener(async (delta) => {
	const state = delta.state?.current;
	if (state !== "complete" && state !== "interrupted") return;
	const [download] = await chrome.downloads.search({ id: delta.id });
	if (!download) return;
	const key = pendingKey(download.url);
	const stored = await chrome.storage.session.get(key);
	const info = stored[key];
	if (!info) return;
	await untrackDownload(download.url);
	const ok = state === "complete";
	if (info.kind === "file") {
		if (ok) await recordSaved([info.historyKey]);
		const reason = delta.error?.current || download.error || "";
		const res = ok ? { ok: true } : failure(globalThis.DeviationLens.downloadErrors.describeInterrupt(reason));
		settleBatchItem(info.batchId, info.item, { ...res, settlesPending: true });
		return;
	}
	const reason = delta.error?.current || download.error || "";
	chrome.runtime
		.sendMessage({ type: "OS_SAVE_DONE", blobUrl: download.url, ok, error: reason, cancelled: reason === "USER_CANCELED" })
		.catch(() => {});
});

let offscreenCreation = null;

async function ensureOffscreen() {
	if (await chrome.offscreen.hasDocument()) return;
	if (!offscreenCreation) {
		offscreenCreation = chrome.offscreen
			.createDocument({
				url: "offscreen.html",
				reasons: ["BLOBS"],
				justification: "Build a ZIP file from the images the user chose and hand it to the downloads API.",
			})
			.finally(() => {
				offscreenCreation = null;
			});
	}
	await offscreenCreation;
}

async function startZipJob({ items, zipName }) {
	const { naming } = globalThis.DeviationLens;
	const { saveMode } = await chrome.storage.local.get("saveMode");
	await ensureOffscreen();
	return chrome.runtime.sendMessage({
		type: "OS_START",
		items,
		zipName: naming.sanitize(zipName) || "deviation-lens-images.zip",
		folder: items[0]?.folder || "",
		saveMode: saveMode || "default",
	});
}

// Never rejects: a thrown error would otherwise stop a batch partway and leave the panel waiting forever.
async function startDownload(item, batchId) {
	let saveMode = "default";
	try {
		const stored = await chrome.storage.local.get("saveMode");
		saveMode = stored.saveMode || "default";
	} catch (_e) {}
	try {
		if (saveMode === "custom") return await writeToCustomFolder(item);
		return await downloadViaBrowser(item, saveMode === "ask", batchId);
	} catch (e) {
		return { ok: false, error: String(e?.message || e), kind: "other" };
	}
}

function armTimeout(ms) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), ms);
	return { signal: controller.signal, done: () => clearTimeout(timer) };
}

async function fetchInfo(url) {
	const guard = armTimeout(15000);
	try {
		let r = await fetch(url, { method: "HEAD", credentials: "include", redirect: "follow", signal: guard.signal });
		const headLen = r.headers.get("content-length");
		const headType = r.headers.get("content-type");
		if (r.ok && headLen) {
			return { ok: true, status: r.status, bytes: Number(headLen), type: headType, finalUrl: r.url };
		}
		r = await fetch(url, { method: "GET", headers: { Range: "bytes=0-0" }, credentials: "include", redirect: "follow", signal: guard.signal });
		const type = r.headers.get("content-type");
		if (r.status === 206) {
			const m = /\/(\d+)\s*$/.exec(r.headers.get("content-range") || "");
			try {
				if (r.body) await r.body.cancel();
			} catch (_e) {}
			if (m) return { ok: true, status: 206, bytes: Number(m[1]), type, finalUrl: r.url };
		}
		const len = r.headers.get("content-length");
		try {
			if (r.body) await r.body.cancel();
		} catch (_e) {}
		if (r.ok) return { ok: true, status: r.status, bytes: len ? Number(len) : null, type, finalUrl: r.url };
		return { ok: false, status: r.status, bytes: null, type, finalUrl: r.url };
	} catch (e) {
		return { ok: false, status: 0, bytes: null, type: null, finalUrl: url, error: String(e?.message || e) };
	} finally {
		guard.done();
	}
}

async function getSizes(urls) {
	const queue = [...new Set((urls || []).filter((u) => typeof u === "string" && u))].slice(0, 60);
	const out = {};
	for (const url of queue) out[url] = await fetchInfo(url);
	return out;
}

let sizeLookupQueue = Promise.resolve();
function serializeSizeLookup(lookup) {
	const result = sizeLookupQueue.then(lookup, lookup);
	sizeLookupQueue = result.then(
		() => undefined,
		() => undefined,
	);
	return result;
}

// Batches of separate files live in session storage, so a worker restart does not lose them: the worker resumes the
// remaining items when it starts again, and the panel keeps polling the same batch.
const BATCH_PREFIX = "batch:";
const BATCH_KEEP_MS = 300000;
const runningBatches = new Set();
let batchWrites = Promise.resolve();

// The download loop, download events and the panel's polls all change the same record, so changes run one at a time.
function updateBatch(id, change) {
	const run = async () => {
		const key = BATCH_PREFIX + id;
		const st = (await chrome.storage.session.get(key))[key];
		if (!st) return null;
		change(st);
		await chrome.storage.session.set({ [key]: st });
		return st;
	};
	const result = batchWrites.then(run, run);
	batchWrites = result.catch(() => {});
	return result;
}

async function readBatches() {
	const all = await chrome.storage.session.get(null);
	return Object.entries(all)
		.filter(([key]) => key.startsWith(BATCH_PREFIX))
		.map(([, st]) => st);
}

// What the panel sees: the queue of items is left out, only its length is needed.
function batchStatus(st) {
	if (!st) return null;
	const { queue, ...rest } = st;
	return { ...rest, queued: queue.length };
}

async function newBatch(items) {
	const stale = (await readBatches()).filter((st) => st.finished && Date.now() - st.finishedAt > BATCH_KEEP_MS);
	if (stale.length) await chrome.storage.session.remove(stale.map((st) => BATCH_PREFIX + st.id));
	const id = `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const st = { id, total: items.length, done: 0, failed: 0, cancelled: 0, pending: 0, current: null, currentItem: null };
	Object.assign(st, { queue: items, finished: false, finishedAt: 0, createdAt: Date.now(), errors: [] });
	await chrome.storage.session.set({ [BATCH_PREFIX + id]: st });
	return st;
}

function maybeFinishBatch(st) {
	if (st.finished || st.queue.length || st.currentItem || st.pending > 0) return;
	st.current = null;
	st.finished = true;
	st.finishedAt = Date.now();
}

function recordResult(st, item, res) {
	if (res.ok) st.done++;
	else if (res.kind === "cancelled") st.cancelled++;
	else {
		st.failed++;
		st.errors.push({ filename: item?.filename || item?.url || "", error: res.error, kind: res.kind || "other", item });
	}
}

// Records how one item ended. A pending browser download is settled again from downloads.onChanged.
function settleBatchItem(batchId, item, res) {
	if (!batchId) return Promise.resolve(null);
	return updateBatch(batchId, (st) => {
		if (res.fromLoop) {
			st.current = null;
			st.currentItem = null;
		}
		if (res.pending) st.pending++;
		else {
			if (res.settlesPending) st.pending--;
			recordResult(st, item, res);
		}
		maybeFinishBatch(st);
	});
}

async function runBatch(id) {
	if (runningBatches.has(id)) return;
	runningBatches.add(id);
	try {
		for (;;) {
			let item = null;
			const st = await updateBatch(id, (s) => {
				item = s.queue.shift() || null;
				s.current = item ? item.filename || item.url : null;
				s.currentItem = item;
				maybeFinishBatch(s);
			});
			if (!st || !item) break;
			const res = await startDownload(item, id);
			await settleBatchItem(id, item, { ...res, fromLoop: true });
			await sleep(350);
		}
	} finally {
		runningBatches.delete(id);
	}
}

// Runs when the worker starts. An item that was being started when the worker stopped is reported as failed,
// since it is unknown whether Chrome received it; the rest of the queue continues.
async function resumeBatches() {
	for (const st of await readBatches()) {
		if (st.finished) {
			if (Date.now() - st.finishedAt > BATCH_KEEP_MS) await chrome.storage.session.remove(BATCH_PREFIX + st.id);
			continue;
		}
		await updateBatch(st.id, (s) => {
			if (s.currentItem) {
				recordResult(s, s.currentItem, { ok: false, kind: "other", error: "The extension restarted while starting this download." });
				s.current = null;
				s.currentItem = null;
			}
			maybeFinishBatch(s);
		});
		runBatch(st.id);
	}
}

resumeBatches().catch(() => {});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "DA_SIZES") {
		serializeSizeLookup(() => getSizes(msg.urls)).then(sendResponse);
		return true;
	}
	if (msg.type === "DA_PROBE") {
		serializeSizeLookup(() => fetchInfo(msg.url)).then(sendResponse);
		return true;
	}
	if (msg.type === "DA_DOWNLOAD") {
		startDownload(msg.item).then(sendResponse);
		return true;
	}
	if (msg.type === "DA_DOWNLOAD_BATCH") {
		newBatch(msg.items || [])
			.then((st) => {
				runBatch(st.id);
				sendResponse({ batchId: st.id });
			})
			.catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
		return true;
	}
	if (msg.type === "DA_DOWNLOAD_ZIP") {
		startZipJob(msg)
			.then(sendResponse)
			.catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
		return true;
	}
	if (msg.type === "DA_SAVE_ZIP") {
		saveZip(msg).then(sendResponse);
		return true;
	}
	if (msg.type === "DA_OFFSCREEN_IDLE") {
		chrome.offscreen.closeDocument().catch(() => {});
		return false;
	}
	if (msg.type === "DA_BATCH_STATUS") {
		chrome.storage.session
			.get(BATCH_PREFIX + msg.batchId)
			.then((stored) => sendResponse(batchStatus(stored[BATCH_PREFIX + msg.batchId])))
			.catch(() => sendResponse(null));
		return true;
	}
	if (msg.type === "DA_ACTIVE_BATCH") {
		readBatches()
			.then((list) => {
				const active = list.filter((st) => !st.finished).sort((a, b) => b.createdAt - a.createdAt)[0];
				sendResponse({ batchId: active?.id || null });
			})
			.catch(() => sendResponse({ batchId: null }));
		return true;
	}
	if (msg.type === "DA_OPEN_SAVER") {
		chrome.tabs.create({ url: chrome.runtime.getURL("saver.html") });
		sendResponse({ ok: true });
		return false;
	}
});
