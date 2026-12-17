const $ = (s) => document.querySelector(s);
const { naming, history: savedHistory, folder, diagnostics } = globalThis.DeviationLens;

const state = {
	tabId: null,
	windowId: null,
	activeTabChangeId: 0,
	pageUrl: "",
	data: null,
	sizes: {},
	selected: new Set(),
	probe: null,
	batchId: null,
	batchOptions: null,
	scannedAt: 0,
	pollTimer: null,
	jobId: null,
	jobTimer: null,
	prefs: {
		zipDownloads: true,
		filenameTemplate: "",
		rememberSaved: false,
		minSize: 0,
		bestOnly: false,
		smallVariants: true,
		showExploreImages: false,
		allowAnyPage: false,
	},
	savedKeys: new Set(),
	busy: false,
	renderLimit: 40,
	range: { items: [], busy: false },
};

let scanRequestId = 0;
let lastAutoScanKey = "";
let sizeObserver = null;
let sizeQueue = [];
const sizeQueued = new Set();
let sizeRequestActive = false;
const failedImageUrls = new Set();

const el = (tag, cls) => {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	return e;
};

function svgIcon(paths, size) {
	const NS = "http://www.w3.org/2000/svg";
	const svg = document.createElementNS(NS, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", String(size || 14));
	svg.setAttribute("height", String(size || 14));
	svg.setAttribute("fill", "none");
	svg.setAttribute("stroke", "currentColor");
	svg.setAttribute("stroke-width", "2");
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("stroke-linejoin", "round");
	paths.forEach((d) => {
		const p = document.createElementNS(NS, "path");
		p.setAttribute("d", d);
		svg.appendChild(p);
	});
	return svg;
}

function fmtBytes(b) {
	if (b == null || !Number.isFinite(b)) return "…";
	const units = ["B", "KB", "MB", "GB"];
	let v = Number(b);
	let i = 0;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

const fmtDims = (w, h) => (w && h ? `${w}×${h}` : "|");

function sendTo(tabId, msg) {
	return new Promise((resolve) => {
		chrome.tabs.sendMessage(tabId, msg, (res) => {
			if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
			else resolve(res);
		});
	});
}

function sendBg(msg) {
	return new Promise((resolve) => {
		chrome.runtime.sendMessage(msg, (res) => {
			if (chrome.runtime.lastError) resolve(null);
			else resolve(res);
		});
	});
}

async function getTargetTab() {
	const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
	return active || null;
}

function isDeviantArtUrl(rawUrl) {
	try {
		const host = new URL(rawUrl).hostname.toLowerCase();
		return host === "deviantart.com" || host.endsWith(".deviantart.com");
	} catch (_e) {
		return false;
	}
}

function isWixmpImageUrl(rawUrl) {
	try {
		return /^images-wixmp-[a-z0-9]+\.wixmp\.com$/i.test(new URL(rawUrl).hostname);
	} catch (_e) {
		return false;
	}
}

function isWebUrl(rawUrl) {
	try {
		return ["http:", "https:"].includes(new URL(rawUrl).protocol);
	} catch (_e) {
		return false;
	}
}

async function ensureContentScript(tab, permissionGranted) {
	const tabId = tab.id;
	const ping = await sendTo(tabId, { type: "DA_PING" });
	if (ping?.ok) return true;
	const url = tab.url || "";
	if (!isWebUrl(url)) return false;
	if (!isDeviantArtUrl(url) && !isWixmpImageUrl(url)) {
		if (!state.prefs.allowAnyPage) return false;
		const originPattern = `${new URL(url).origin}/*`;
		const permission = { origins: [originPattern] };
		const allowed = permissionGranted || (await chrome.permissions.contains(permission));
		if (!allowed) return false;
	}
	try {
		// A copy left behind by an earlier version of the extension no longer answers, and would stop a new one from starting.
		await chrome.scripting.executeScript({
			target: { tabId },
			func: () => {
				const stale = window.__DA_IMAGE_HUNTER__;
				if (typeof stale?.stop === "function") stale.stop();
				delete window.__DA_IMAGE_HUNTER__;
			},
		});
		await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
	} catch (_e) {}
	const ping2 = await sendTo(tabId, { type: "DA_PING" });
	return !!ping2?.ok;
}

function showNotice(text, kind, action) {
	const n = $("#notice");
	if (!text) {
		n.classList.add("hidden");
		n.textContent = "";
		return;
	}
	n.className = `notice${kind ? ` ${kind}` : ""}`;
	n.textContent = text;
	if (action) {
		const button = el("button", "btn noticeAction");
		button.type = "button";
		button.textContent = action.label;
		button.addEventListener("click", () => {
			showNotice("");
			action.run();
		});
		n.appendChild(button);
	}
}

function setProgress(text) {
	const p = $("#progress");
	if (!text) {
		p.classList.add("hidden");
		p.textContent = "";
		return;
	}
	p.classList.remove("hidden");
	p.textContent = text;
}

function setBusy(busy, label) {
	state.busy = busy;
	["#btnRescan", "#btnReveal", "#btnBest", "#btnSelected", "#btnAll", "#btnCopy"].forEach((s) => {
		const b = $(s);
		if (b) b.disabled = busy || (s === "#btnBest" && !state.data);
	});
	$("#btnReveal").textContent = busy && label === "reveal" ? "Revealing…" : "Reveal full";
	$("#btnRescan").textContent = busy && label === "scan" ? "Scanning…" : "Rescan";
}

function allImages() {
	if (!state.data) return [];
	state.data.assets.forEach((asset) => {
		asset.images = asset.images.filter((img) => !failedImageUrls.has(img.url));
	});
	state.data.assets = state.data.assets.filter((asset) => asset.images.length > 0);
	const out = [];
	state.data.assets.forEach((asset) => {
		asset.images.forEach((img) => {
			out.push({ img, asset });
		});
	});
	return out;
}

function meetsMinSize(img) {
	const { minSize } = state.prefs;
	const longest = Math.max(img.w || 0, img.h || 0);
	// Originals often have unknown dimensions, and should not be hidden for that.
	return !minSize || !longest || longest >= minSize;
}

function assetKey(asset, img) {
	return naming.withoutQuery(asset?.base || img?.url);
}

function isSaved(asset, img) {
	return state.prefs.rememberSaved && state.savedKeys.has(assetKey(asset, img));
}

// A single artwork page lists the sizes of one image, so Best only would just hide the choice.
function bestOnlyApplies() {
	const d = state.data;
	return !!(state.prefs.bestOnly && d?.page && (d.assets.length > 1 || !d.page.isArtPage));
}

function activeFilterLabels() {
	const labels = [];
	if (state.prefs.minSize) labels.push(`${tierFor(state.prefs.minSize).replace(/\+$/, "")}+ only`);
	if (bestOnlyApplies()) labels.push("best only");
	if (!state.prefs.smallVariants) labels.push("small variants hidden");
	return labels;
}

function visibleImages() {
	const showSmall = state.prefs.smallVariants;
	let list = allImages().filter(({ img }) => meetsMinSize(img));
	if (!showSmall) {
		list = list.filter(({ img }) => {
			if (img.role === "crop") return false;
			if (img.role === "scaled" && Math.max(img.w || 0, img.h || 0) < 400) return false;
			return true;
		});
	}
	if (bestOnlyApplies()) {
		const rank = (img) => (img.role === "download" ? 0 : img.role === "max" ? 1 : 2);
		const byAsset = new Map();
		list.forEach((entry) => {
			const cur = byAsset.get(entry.asset);
			if (!cur) {
				byAsset.set(entry.asset, entry);
				return;
			}
			const re = rank(entry.img);
			const rc = rank(cur.img);
			if (re < rc || (re === rc && entry.img.w * entry.img.h > cur.img.w * cur.img.h)) {
				byAsset.set(entry.asset, entry);
			}
		});
		list = [...byAsset.values()];
	}
	return list;
}

function updateActionLabels() {
	const visible = visibleImages();
	const checked = visible.filter(({ img }) => state.selected.has(img.url));
	$("#btnSelected").textContent = `Download selected (${checked.length})`;
	const zipActive = !!state.jobId;
	$("#btnSelected").disabled = state.busy || zipActive || checked.length === 0;
	$("#btnAll").disabled = state.busy || zipActive || visible.length === 0;
	$("#btnAll").title = state.prefs.zipDownloads ? "Save all visible images as one ZIP file" : "Save all visible images as separate files";
	$("#btnSelected").title = state.prefs.zipDownloads
		? "Save 2 or more selected images as one ZIP file"
		: "Save the selected images as separate files";
	updateRangeButton();
	const hasBest = pickBest().length > 0;
	$("#btnBest").disabled = state.busy || !hasBest;
	const dl = state.data?.page?.downloadUrl;
	$("#btnBest").title = dl ? "Prefers the original download from the page when available" : "Max quality reconstruction from the CDN token limits";
}

function renderSummary() {
	const d = state.data;
	const s = $("#summary");
	s.classList.remove("hidden");
	s.textContent = "";
	const imgs = allImages();
	const bestDims = imgs.reduce(
		(acc, { img }) => {
			const px = (img.w || 0) * (img.h || 0);
			return px > acc.px ? { px, label: fmtDims(img.w, img.h) } : acc;
		},
		{ px: 0, label: "|" },
	);

	const add = (text, cls) => {
		const span = el("span", cls || "");
		span.textContent = text;
		s.appendChild(span);
	};

	if (d.rangeMode) {
		add(`${imgs.length} image${imgs.length === 1 ? "" : "s"} published in range`);
		add(`${d.assets.length} deviation${d.assets.length === 1 ? "" : "s"}`);
	} else {
		add(`${imgs.length} image${imgs.length === 1 ? "" : "s"} found`);
		add(`${d.assets.length} asset${d.assets.length === 1 ? "" : "s"} on page`);
	}
	add(`best ${bestDims.label}`);
	if (d.page.downloadUrl) add("original download detected", "ok");
	else if (d.assets.some((a) => a.bestUrl)) add("max CDN quality reconstructed");
	if (d.truncated) add(`more than ${d.assets.length} assets found, only these were transferred`, "warn");
	// These filters live in Settings, so show here why images might be missing.
	const filters = activeFilterLabels();
	if (filters.length) add(`Filters: ${filters.join(", ")}`, "warn");
}

function chip(text, cls) {
	const c = el("span", `chip${cls ? ` ${cls}` : ""}`);
	c.textContent = text;
	return c;
}

function buildRow(img, asset) {
	const rowScanId = scanRequestId;
	const li = el("li", "row");
	li.dataset.url = img.url;
	li.dataset.role = img.role;
	if (img.role === "download" || img.role === "max") li.classList.add("best");

	const pick = el("input", "pick");
	pick.type = "checkbox";
	pick.checked = state.selected.has(img.url);
	pick.addEventListener("change", () => {
		if (pick.checked) state.selected.add(img.url);
		else state.selected.delete(img.url);
		updateActionLabels();
	});
	li.appendChild(pick);

	const thumb = el("img", "thumb");
	thumb.loading = "lazy";
	thumb.alt = "";
	thumb.src = asset.thumbUrl || img.url;
	let triedFullImage = false;
	thumb.addEventListener("error", () => {
		if (rowScanId !== scanRequestId) return;
		if (!triedFullImage && thumb.src !== img.url) {
			triedFullImage = true;
			thumb.src = img.url;
			return;
		}
		removeUnavailableImage(img.url);
	});
	li.appendChild(thumb);

	const meta = el("div", "meta");
	const line1 = el("div", "line1");
	const dims = el("span", "dims");
	dims.textContent = img.role === "download" ? "original file" : fmtDims(img.w, img.h);
	line1.appendChild(dims);
	const size = el("span", "size");
	size.dataset.sizeFor = img.url;
	size.dataset.sizeRole = img.role;
	size.textContent = "…";
	line1.appendChild(size);
	meta.appendChild(line1);

	const line2 = el("div", "line2");
	if (isSaved(asset, img)) line2.appendChild(chip("Saved", "saved"));
	if (asset?.date) line2.appendChild(chip(asset.date, "tier"));
	line2.appendChild(chip(img.roleLabel, img.role === "download" ? "role-download" : img.role === "max" ? "role-max" : ""));
	if (img.role === "download") line2.appendChild(chip(img.ext.toUpperCase()));
	else {
		if (img.q) line2.appendChild(chip(`q${img.q}`));
		line2.appendChild(chip(img.ext.toUpperCase()));
		if (img.tier) line2.appendChild(chip(img.tier, "tier"));
		if (!img.exact) line2.appendChild(chip("approx"));
	}
	meta.appendChild(line2);
	li.appendChild(meta);

	const actions = el("div", "rowActions");
	const mkIcon = (cls, title, paths) => {
		const b = el("button", `iconBtn ${cls}`);
		b.title = title;
		b.appendChild(svgIcon(paths));
		return b;
	};
	actions.appendChild(mkIcon("dl", "Download this image", ["M12 4v11", "m7 10 5 5 5-5", "M5 20h14"]));
	actions.appendChild(
		mkIcon("open", "Open in a new tab", ["M14 4h6v6", "M20 4l-9 9", "M10 6H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"]),
	);
	actions.appendChild(mkIcon("copy", "Copy URL", ["M9 9h10v10H9z", "M5 15V5h10"]));
	li.appendChild(actions);
	return li;
}

function renderList(keepScroll) {
	const list = $("#list");
	const prevScroll = keepScroll ? list.scrollTop : 0;
	list.textContent = "";
	const d = state.data;
	const visible = visibleImages();
	if (!d.assets.length || !visible.length) {
		const empty = el("li", "empty");
		const big = el("div", "big");
		const small = el("div", "");
		if (d.assets.length) {
			big.textContent = "No images match your filters";
			small.textContent = "Lower the minimum size or turn on Small variants in Settings to see more.";
		} else {
			big.textContent = "No images found in the main view";
			small.textContent = "Open a deviation page, a gallery, or scroll the page so the images load, then press Rescan.";
		}
		empty.appendChild(big);
		empty.appendChild(small);
		list.appendChild(empty);
		return;
	}
	const visibleSet = new Set(visible.map((v) => v.img));
	const total = d.assets.length;
	const shown = Math.min(state.renderLimit, total);

	const countBar = el("li", "listCount");
	if (d.rangeMode) {
		countBar.textContent = `Published ${d.rangeMode.from} → ${d.rangeMode.to} · showing ${shown} of ${total} · ${visible.length} image${visible.length === 1 ? "" : "s"}`;
	} else {
		countBar.textContent = `Showing ${shown} of ${total} asset${total === 1 ? "" : "s"} · ${visible.length} image${visible.length === 1 ? "" : "s"}`;
	}
	if (d.truncated) {
		const warn = el("span", "warn");
		warn.textContent = "600+ assets, only the first 600 were transferred";
		countBar.appendChild(warn);
	}
	list.appendChild(countBar);

	const showSmall = state.prefs.smallVariants;
	d.assets.slice(0, shown).forEach((asset, idx) => {
		const rows = asset.images.filter((img) => visibleSet.has(img));
		if (!rows.length) return;
		const head = el("li", "asset-head");
		if (asset.title) {
			const t = asset.title.length > 64 ? `${asset.title.slice(0, 61)}…` : asset.title;
			head.textContent = asset.date ? `${asset.date} · ${t}` : t;
		} else {
			head.textContent = `Asset ${idx + 1} · ${asset.caps ? `${fmtDims(asset.caps.w, asset.caps.h)} max` : asset.ext.toUpperCase()}`;
		}
		if (asset.downloadUrl) {
			const best = el("span", "best");
			best.textContent = "original download available";
			head.appendChild(best);
		} else if (asset.bestUrl) {
			const best = el("span", "best");
			best.textContent = "reconstructed max quality";
			head.appendChild(best);
		}
		list.appendChild(head);
		rows.forEach((img) => {
			list.appendChild(buildRow(img, asset));
		});
	});

	if (total > shown) {
		const more = el("li", "loadMore");
		const btn = el("button", "btn");
		const step = Math.min(40, total - shown);
		btn.textContent = `Load ${step} more (${total - shown} remaining)`;
		btn.addEventListener("click", () => {
			state.renderLimit += 40;
			renderList(true);
			loadSizes();
			updateActionLabels();
		});
		more.appendChild(btn);
		list.appendChild(more);
	}

	if (!showSmall) {
		const tip = el("li", "asset-head");
		tip.textContent = "scaled/cropped thumbnails hidden";
		list.appendChild(tip);
	}
	list.scrollTop = prevScroll;
}

function resetSizeQueue() {
	sizeQueue = [];
	sizeQueued.clear();
	if (sizeObserver) sizeObserver.disconnect();
}

function renderSizeResult(url, info) {
	state.sizes[url] = info || { ok: false, status: 0 };
	const text = info?.ok ? fmtBytes(info.bytes) : info?.status ? `HTTP ${info.status}` : "|";
	document.querySelectorAll(`[data-size-for="${CSS.escape(url)}"]`).forEach((cell) => {
		cell.textContent = text;
	});
}

function isPermanentImageFailure(info) {
	return !!(info && !info.ok && [401, 403, 404, 410].includes(info.status));
}

function removeUnavailableImage(url) {
	if (!url || failedImageUrls.has(url) || !state.data) return;
	const exists = state.data.assets.some((asset) => asset.images.some((img) => img.url === url));
	if (!exists) return;
	failedImageUrls.add(url);
	state.selected.delete(url);
	delete state.sizes[url];
	renderSummary();
	renderList(true);
	updateActionLabels();
	loadSizes();
}

function renderDownloadProbe(info) {
	state.probe = info || { ok: false, status: 0 };
	const row = document.querySelector('.row[data-role="download"]');
	if (!row) return;
	const line2 = row.querySelector(".line2");
	if (!line2) return;
	if (state.probe.ok) {
		if (!line2.querySelector(".verified")) line2.appendChild(chip("verified", "verified"));
	} else {
		row.classList.add("warn");
		if (!line2.querySelector(".login")) line2.appendChild(chip("login required?", "login"));
	}
	updateActionLabels();
}

function queueSizeRequest(cell) {
	const url = cell.dataset.sizeFor;
	if (!url || failedImageUrls.has(url) || state.sizes[url]) return;
	const requestId = scanRequestId;
	const key = `${requestId}:${url}`;
	if (sizeQueued.has(key)) return;
	sizeQueued.add(key);
	sizeQueue.push({ url, requestId, isDownload: cell.dataset.sizeRole === "download" });
	pumpSizeQueue();
}

async function pumpSizeQueue() {
	if (sizeRequestActive) return;
	const item = sizeQueue.shift();
	if (!item) return;
	const key = `${item.requestId}:${item.url}`;
	if (item.requestId !== scanRequestId || failedImageUrls.has(item.url)) {
		sizeQueued.delete(key);
		pumpSizeQueue();
		return;
	}
	sizeRequestActive = true;
	try {
		const response = await sendBg(item.isDownload ? { type: "DA_PROBE", url: item.url } : { type: "DA_SIZES", urls: [item.url] });
		if (item.requestId === scanRequestId) {
			const info = item.isDownload ? response : response?.[item.url];
			if (isPermanentImageFailure(info)) removeUnavailableImage(item.url);
			else {
				renderSizeResult(item.url, info);
				if (item.isDownload) renderDownloadProbe(info);
			}
		}
	} catch (_e) {
		if (item.requestId === scanRequestId) renderSizeResult(item.url, null);
	} finally {
		sizeRequestActive = false;
		sizeQueued.delete(key);
		await new Promise((resolve) => setTimeout(resolve, 100));
		pumpSizeQueue();
	}
}

function loadSizes() {
	const list = $("#list");
	if (!sizeObserver) {
		sizeObserver = new IntersectionObserver(
			(entries) => {
				entries.forEach((entry) => {
					if (!entry.isIntersecting) return;
					sizeObserver.unobserve(entry.target);
					queueSizeRequest(entry.target);
				});
			},
			{ root: list, rootMargin: "72px 0px" },
		);
	}
	list.querySelectorAll("[data-size-for]").forEach((cell) => {
		const url = cell.dataset.sizeFor;
		if (failedImageUrls.has(url)) return;
		if (state.sizes[url]) {
			const info = state.sizes[url];
			cell.textContent = info.ok ? fmtBytes(info.bytes) : info.status ? `HTTP ${info.status}` : "|";
			return;
		}
		sizeObserver.observe(cell);
	});
}

function pickBest() {
	const list = allImages();
	if (!list.length) return [];
	const dl = list.find(({ img }) => img.role === "download");
	const max = list.find(({ img }) => img.role === "max");
	const upgraded = list.filter(({ img }) => img.upgraded).sort((a, b) => b.img.w * b.img.h - a.img.w * a.img.h)[0];
	const biggest = list.filter(({ img }) => img.w && img.h).sort((a, b) => b.img.w * b.img.h - a.img.w * a.img.h)[0];
	const dlBroken = dl && state.probe && state.probe.ok === false;
	if (dl && !dlBroken) return [dl];
	if (max) return [max];
	if (upgraded) return [upgraded];
	return biggest ? [biggest] : [list[0]];
}

function tierFor(w) {
	if (!w) return "";
	if (w >= 3840) return "4K+";
	if (w >= 2560) return "QHD+";
	if (w >= 1920) return "FHD";
	if (w >= 1280) return "HD";
	return "SD";
}

function filenameFor(img, asset) {
	const p = state.data.page;
	const ext = (img.ext || "jpg") === "jpeg" ? "jpg" : img.ext || "jpg";
	if (state.prefs.filenameTemplate) {
		const values = {
			artist: p.artist,
			title: asset?.title || p.title,
			date: asset?.date,
			id: asset?.id || p.deviationId,
			width: img.w,
			height: img.h,
		};
		return { filename: naming.renderTemplate(state.prefs.filenameTemplate, values, ext), folder: "DeviantArt" };
	}
	const artist = (p.artist || "deviantart").replace(/\s+/g, "_");
	if (asset?.date) {
		const fallback = asset.id ? `deviation-${asset.id}` : "deviation";
		const t =
			String(asset.title || fallback)
				.replace(/[^\w\- ]+/g, "")
				.trim()
				.replace(/\s+/g, "_")
				.slice(0, 90) || fallback;
		return { filename: `${artist}_${asset.date}_${t}.${ext}`, folder: "DeviantArt" };
	}
	const title = (p.title || "artwork").replace(/\s+/g, "_");
	const dims = img.w && img.h ? `_(${img.w}x${img.h})` : "";
	const roleTag = img.role === "max" || img.role === "download" ? "" : `_[${(img.roleLabel || img.role).replace(/\s+/g, "-")}]`;
	return { filename: `${artist}_-_${title}${roleTag}${dims}.${ext}`, folder: "DeviantArt" };
}

function itemFor({ img, asset }) {
	const p = state.data.page;
	const f = filenameFor(img, asset);
	// Only full-quality saves count as having saved the artwork. A thumbnail should not hide the original later.
	const fullQuality = img.role === "download" || img.role === "max";
	return {
		url: img.url,
		filename: f.filename,
		folder: f.folder,
		meta: {
			artist: p.artist || "",
			title: asset?.title || p.title || "",
			date: asset?.date || "",
			pageUrl: asset?.deviationUrl || p.url || "",
			width: img.w || 0,
			height: img.h || 0,
			historyKey: state.prefs.rememberSaved && fullQuality ? assetKey(asset, img) : "",
		},
	};
}

function zipNameFor(count) {
	const { page, rangeMode } = state.data;
	const artist = (page.artist || "").replace(/\s+/g, "_");
	if (rangeMode) return `${[artist, rangeMode.from, rangeMode.to].filter(Boolean).join("_")}.zip`;
	const title = (page.title || "images").replace(/\s+/g, "_").slice(0, 80);
	const today = new Date().toLocaleDateString("en-CA");
	return `${[artist, title, `${count}-images`, today].filter(Boolean).join("_")}.zip`;
}

const rescanAction = { label: "Rescan", run: () => scan(false, true) };

async function downloadEntries(entries, label) {
	// A click that does nothing looks like a broken extension, so an empty list always says why.
	if (!entries.length) {
		showNotice("Nothing to download: no images were found on this page. Press Rescan to look again.", "warn", rescanAction);
		return;
	}
	startBatch(entries.map(itemFor), label);
}

// Bulk actions leave out artwork that is already saved. Picking an image directly always downloads it.
function downloadNew(entries, label) {
	const fresh = entries.filter(({ img, asset }) => !isSaved(asset, img));
	const skipped = entries.length - fresh.length;
	if (entries.length && !fresh.length) {
		showNotice(`All ${entries.length} image(s) are already saved.`, "", { label: "Download anyway", run: () => downloadEntries(entries, label) });
		return;
	}
	if (skipped) showNotice(`${skipped} already saved, skipped.`);
	downloadEntries(fresh, label);
}

let resolveSaveChoice = null;

function finishSaveChoice(mode) {
	const resolve = resolveSaveChoice;
	resolveSaveChoice = null;
	$("#saveChoice").close();
	resolve?.(mode);
}

function initSaveChoice() {
	const remember = async (mode) => {
		await chrome.storage.local.set({ saveMode: mode });
		finishSaveChoice(mode);
	};
	$("#btnChoiceFolder").addEventListener("click", async () => {
		$("#saveChoiceError").classList.add("hidden");
		try {
			const handle = await window.showDirectoryPicker({ mode: "readwrite" });
			await folder.setFolderHandle(handle);
			await chrome.storage.local.set({ saveMode: "custom", folderName: handle.name });
			finishSaveChoice("custom");
		} catch (e) {
			// Closing the picker leaves the choice open, so the user can still pick another option.
			if (e?.name === "AbortError") return;
			$("#saveChoiceError").textContent = `Could not use that folder: ${e?.message || e}`;
			$("#saveChoiceError").classList.remove("hidden");
		}
	});
	$("#btnChoiceAsk").addEventListener("click", () => remember("ask"));
	$("#btnChoiceDefault").addEventListener("click", () => remember("default"));
	$("#btnChoiceCancel").addEventListener("click", () => finishSaveChoice(null));
	// Also covers the Escape key. This event arrives late, so it can belong to an earlier opening of the dialog.
	$("#saveChoice").addEventListener("close", () => {
		if (!$("#saveChoice").open) finishSaveChoice(null);
	});
}

function askSaveLocation() {
	// Some Chromium browsers do not offer folder picking, which leaves the other two options.
	$("#btnChoiceFolder").classList.toggle("hidden", typeof window.showDirectoryPicker !== "function");
	$("#saveChoiceError").classList.add("hidden");
	return new Promise((resolve) => {
		resolveSaveChoice = resolve;
		$("#saveChoice").showModal();
	});
}

// Returns false if the download should not start. Every download path comes through here, on a user click.
async function ensureSaveLocation() {
	const { saveMode: stored } = await chrome.storage.local.get("saveMode");
	const saveMode = stored || (await askSaveLocation());
	if (!saveMode) return false;
	if (saveMode !== "custom") return true;
	const access = await folder.requestAccess();
	if (access.ok) return true;
	showNotice(`${access.error} Choose where to save, then download again.`, "err", changeLocationAction);
	return false;
}

// The location is asked for once and then remembered, so a broken choice needs a way back to the same question.
async function changeSaveLocation() {
	const mode = await askSaveLocation();
	if (mode) showNotice("Save location changed. Press Download again.");
}

const changeLocationAction = { label: "Change save location", run: changeSaveLocation };

async function startBatch(items, label, options) {
	if (!items.length) {
		showNotice("Nothing to download. Press Rescan to look for images again.", "warn", rescanAction);
		return;
	}
	if (!(await ensureSaveLocation())) return;
	if (!options?.fresh && Date.now() - state.scannedAt > LINK_MAX_AGE_MS) {
		setProgress("Getting fresh links…");
		const fresh = await freshLinkMap();
		setProgress("");
		if (fresh) items = items.map((item) => ({ ...item, url: fresh(item.url) }));
	}
	if (!options?.separateFiles && state.prefs.zipDownloads && items.length > 1) {
		startZip(items);
		return;
	}
	const res = await sendBg({ type: "DA_DOWNLOAD_BATCH", items });
	if (!res?.batchId) {
		showNotice("Could not start the download: the extension did not respond. Close and reopen the panel, then try again.", "err");
		return;
	}
	state.batchId = res.batchId;
	state.batchOptions = options || null;
	setProgress(`${label}: 0/${items.length}`);
	pollBatch();
}

// Image and download links carry access tokens that expire after a while, and the side panel can stay open for hours.
const LINK_MAX_AGE_MS = 10 * 60 * 1000;
const fileKeyOf = (url) => (/^https:\/\/[^/]+\/[fu]\/[^/]+\/[^/?#]+/i.exec(url) || [])[0] || "";

// Asks the page for current links and returns a function that swaps an old link for its fresh copy, or null when the
// tab has moved to another page. An address the page does not list, such as an upgraded size, takes the fresh token of
// the same file. Also updates the panel's own list, so later actions use the fresh links too.
async function freshLinkMap() {
	if (typeof state.tabId !== "number") return null;
	const tab = await chrome.tabs.get(state.tabId).catch(() => null);
	if (!tab || tab.url !== state.pageUrl) return null;
	const res = await sendTo(state.tabId, { type: "DA_FRESH_LINKS" });
	if (!res?.ok || !Array.isArray(res.urls)) return null;
	const exact = new Map();
	const tokenOfFile = new Map();
	for (const url of res.urls) {
		exact.set(naming.withoutQuery(url), url);
		const file = fileKeyOf(url);
		const query = url.indexOf("?");
		if (file && query > 0 && !tokenOfFile.has(file)) tokenOfFile.set(file, url.slice(query));
	}
	const fresh = (url) => {
		const hit = exact.get(naming.withoutQuery(url));
		if (hit) return hit;
		const query = tokenOfFile.get(fileKeyOf(url));
		return query && url.includes("?") ? naming.withoutQuery(url) + query : url;
	};
	state.scannedAt = Date.now();
	applyFreshLinks(fresh);
	return fresh;
}

function applyFreshLinks(fresh) {
	if (!state.data) return;
	let changed = false;
	for (const { img } of allImages()) {
		const url = fresh(img.url);
		if (url === img.url) continue;
		if (state.selected.delete(img.url)) state.selected.add(url);
		img.url = url;
		changed = true;
	}
	for (const holder of [state.data.page, ...state.data.assets]) {
		if (holder?.downloadUrl) holder.downloadUrl = fresh(holder.downloadUrl);
	}
	if (changed) renderList();
}

async function startZip(items) {
	if (state.jobId) {
		showNotice("A ZIP download is already running.", "warn");
		return;
	}
	const res = await sendBg({ type: "DA_DOWNLOAD_ZIP", items, zipName: zipNameFor(items.length) });
	if (!res?.ok) {
		showNotice(res?.error || "Could not start the ZIP download.", "err");
		return;
	}
	setProgress(`Preparing ZIP: 0/${items.length}`);
	attachJob(res.jobId);
}

function attachJob(jobId) {
	state.jobId = jobId;
	$("#btnCancelJob").classList.remove("hidden");
	updateActionLabels();
	pollJob();
}

function detachJob() {
	clearTimeout(state.jobTimer);
	state.jobId = null;
	$("#btnCancelJob").classList.add("hidden");
	updateActionLabels();
}

function jobProgressText(st) {
	if (st.phase === "saving") return st.saveMode === "ask" ? "ZIP ready. Choose where to save it…" : "Saving ZIP…";
	const failed = st.failed ? ` · ${st.failed} failed` : "";
	const current = st.current ? ` · ${st.current}` : "";
	return `Preparing ZIP: ${st.done + st.failed}/${st.total}${failed}${current}`;
}

async function pollJob() {
	clearTimeout(state.jobTimer);
	const jobId = state.jobId;
	if (!jobId) return;
	const st = await sendBg({ type: "OS_STATUS", jobId });
	if (state.jobId !== jobId) return;
	if (!st) {
		setProgress("");
		detachJob();
		return;
	}
	if (st.finished) {
		finishJob(st);
		return;
	}
	setProgress(jobProgressText(st));
	state.jobTimer = setTimeout(pollJob, 500);
}

function finishJob(st) {
	detachJob();
	if (st.cancelled) {
		setProgress("ZIP download cancelled.");
		return;
	}
	const retry = st.failedItems.length
		? { label: "Save failed as separate files", run: () => startBatch(st.failedItems, "Failed images", { separateFiles: true }) }
		: null;
	if (st.error) {
		setProgress("");
		showNotice(`ZIP download failed: ${st.error}`, "err", retry);
		return;
	}
	const where = st.savedNames.length > 1 ? `${st.savedNames.length} ZIP files` : st.savedNames[0];
	setProgress(`Saved ${st.done} image(s) to ${where}`);
	if (st.failed) showNotice(`${st.failed} image(s) could not be added to the ZIP: ${st.firstError}`, "warn", retry);
}

let diagReport = "";

// "Download not working?": runs the checks in lib/diagnostics.js and says what to do about each problem.
// When that is not enough, the report goes by email or to the store's Support tab: most people do not use GitHub.
async function openDiagnostics() {
	const dialog = $("#diagDialog");
	$("#diagList").replaceChildren();
	$("#diagStatus").textContent = "";
	$("#diagIntro").textContent = "Checking the extension, the save location and this page…";
	$("#diagHelp").classList.add("hidden");
	$("#btnDiagCopy").disabled = true;
	diagReport = "";
	if (!dialog.open) dialog.showModal();
	const images = allImages();
	const page = {
		tabId: state.tabId,
		pageUrl: state.pageUrl,
		scannedAt: state.scannedAt,
		imageCount: images.length,
		sampleUrl: pickBest()[0]?.img.url || images[0]?.img.url || "",
	};
	const checks = await diagnostics.run(page);
	diagReport = diagnostics.report(checks, page);
	for (const check of checks) {
		const item = el("li", check.status);
		const title = el("b");
		title.textContent = `${check.label} · ${diagnostics.STATUS_LABEL[check.status] || check.status}`;
		const detail = el("span");
		detail.textContent = check.detail;
		item.append(title, detail);
		$("#diagList").appendChild(item);
	}
	const problems = checks.filter((c) => c.status === "err" || c.status === "warn").length;
	$("#diagIntro").textContent = problems
		? `Found ${problems} thing(s) to fix. Each line says what to do.`
		: "No problems found. If downloads still fail, send us the report below.";
	$("#linkDiagEmail").href = diagnostics.emailUrl(diagReport);
	$("#diagHelp").classList.remove("hidden");
	$("#btnDiagCopy").disabled = false;
}

async function copyDiagReport(message) {
	const ok = await copyText(diagReport);
	$("#diagStatus").textContent = ok ? message : "Could not copy the report. Select the lines above and copy them instead.";
}

function initDiagnostics() {
	const email = diagnostics.SUPPORT_EMAIL;
	$("#btnDiag").addEventListener("click", openDiagnostics);
	$("#btnDiagClose").addEventListener("click", () => $("#diagDialog").close());
	// The link opens the email app with the report filled in. The copy is for when no email app is set up.
	$("#linkDiagEmail").addEventListener("click", () =>
		copyDiagReport(`Your email app should open with the report. If it does not, write to ${email} and paste the report: it is copied.`),
	);
	$("#linkDiagStore").addEventListener("click", () =>
		copyDiagReport("Report copied. On the Support tab, choose to report a problem or ask a question, and paste it into your message."),
	);
	$("#btnDiagCopy").addEventListener("click", () =>
		copyDiagReport(`Report copied. Paste it into an email to ${email}, or on the Chrome Web Store Support tab.`),
	);
	$("#btnDiagReset").addEventListener("click", async () => {
		await diagnostics.resetDownloadSettings();
		state.batchId = null;
		clearTimeout(state.pollTimer);
		setProgress("");
		await openDiagnostics();
		$("#diagStatus").textContent = "Download settings were reset. The next download asks where to save.";
	});
}

// Reopening the panel during a download of separate files picks its progress back up.
async function resumeActiveBatch() {
	const active = await sendBg({ type: "DA_ACTIVE_BATCH" });
	if (!active?.batchId || state.batchId) return;
	state.batchId = active.batchId;
	state.batchOptions = null;
	pollBatch();
}

async function resumeActiveJob() {
	const active = await sendBg({ type: "OS_ACTIVE" });
	if (active?.jobId && !state.jobId) attachJob(active.jobId);
}

async function pollBatch() {
	clearTimeout(state.pollTimer);
	if (!state.batchId) return;
	const st = await sendBg({ type: "DA_BATCH_STATUS", batchId: state.batchId });
	if (!st) {
		state.batchId = null;
		setProgress("");
		showNotice("Lost track of the download because the extension restarted. Open chrome://downloads to see what was saved.", "warn");
		return;
	}
	setProgress(batchProgressText(st));
	if (!st.finished) {
		state.pollTimer = setTimeout(pollBatch, 500);
		return;
	}
	state.batchId = null;
	finishBatch(st);
}

function batchProgressText(st) {
	const settled = st.done + st.failed + (st.cancelled || 0);
	const failed = st.failed ? ` · ${st.failed} failed` : "";
	const cancelled = st.cancelled ? ` · ${st.cancelled} cancelled` : "";
	if (st.finished) return `done: ${settled}/${st.total}${failed}${cancelled}`;
	const detail = st.current ? ` · ${st.current}` : st.pending ? ` · waiting for Chrome to finish ${st.pending} file(s)` : "";
	return `downloading: ${settled}/${st.total}${failed}${cancelled}${detail}`;
}

// Expired links are fixed once without asking. Otherwise the notice offers the fix that matches the failure:
// fresh links, another save location, or simply trying again.
async function finishBatch(st) {
	if (!st.failed) return;
	const errors = st.errors || [];
	const failedItems = errors.map((e) => e.item).filter(Boolean);
	if (!state.batchOptions?.fresh && errors.some((e) => e.kind === "link")) {
		showNotice("Some links had expired. Getting fresh links and trying again…");
		const fresh = await freshLinkMap();
		const retry = fresh ? failedItems.map((item) => ({ ...item, url: fresh(item.url) })) : [];
		if (retry.some((item, i) => item.url !== failedItems[i].url)) {
			showNotice("");
			startBatch(retry, "Retrying with fresh links", { separateFiles: true, fresh: true });
			return;
		}
	}
	const first = errors[0]?.error || "Unknown error.";
	const text = st.failed === st.total ? `Download failed. ${first}` : `${st.failed} of ${st.total} image(s) failed. ${first}`;
	let action = null;
	if (errors.some((e) => e.kind === "link")) action = rescanAction;
	else if (errors.some((e) => e.kind === "folder")) action = changeLocationAction;
	else if (failedItems.length) {
		action = { label: "Retry failed", run: () => startBatch(failedItems, "Retry failed", { separateFiles: true }) };
	}
	showNotice(text, "err", action);
}

async function copyText(text) {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch (_e) {
		const ta = el("textarea");
		ta.value = text;
		document.body.appendChild(ta);
		ta.select();
		let ok = false;
		try {
			ok = document.execCommand("copy");
		} catch (_e2) {}
		ta.remove();
		return ok;
	}
}

async function scan(deep, userInitiated) {
	const requestId = ++scanRequestId;
	failedImageUrls.clear();
	resetSizeQueue();
	const initialUrl = state.pageUrl;
	let permissionRequest = null;
	let requestedOrigin = "";
	if (userInitiated && state.prefs.allowAnyPage && isWebUrl(initialUrl) && !isDeviantArtUrl(initialUrl) && !isWixmpImageUrl(initialUrl)) {
		requestedOrigin = new URL(initialUrl).origin;
		permissionRequest = chrome.permissions.request({ origins: [`${requestedOrigin}/*`] });
	}
	setBusy(true, deep ? "reveal" : "scan");
	showNotice(deep ? "Clicking the artwork to reveal the full-resolution viewer…" : "Scanning the active tab…");
	setProgress(deep ? "" : "Looking for images…");
	state.data = { assets: [], totalAssets: 0, page: { title: "Scanning…", artist: "", downloadUrl: null } };
	state.range = { items: [], busy: false };
	state.sizes = {};
	state.probe = null;
	state.renderLimit = 40;
	state.selected = new Set();
	$("#pageMeta").textContent = "Scanning the active tab…";
	renderSummary();
	renderList();
	updateActionLabels();

	try {
		// Resolve the active tab on every scan. The side panel remains alive when
		// Chrome switches tabs, so its previously stored tab ID can be stale.
		const tab = await getTargetTab();
		if (requestId !== scanRequestId) return;
		if (!tab || typeof tab.id !== "number") {
			$("#pageMeta").textContent = "No active page found";
			showNotice("Open a web page in this window, then press Rescan.", "warn");
			return;
		}
		const tabId = tab.id;
		const url = tab.url || "";
		state.tabId = tabId;
		state.pageUrl = url;

		if (!isDeviantArtUrl(url) && !isWixmpImageUrl(url) && !state.prefs.allowAnyPage) {
			$("#pageMeta").textContent = "Unsupported page";
			showNotice("This page is outside DeviantArt. Enable “Find images on any page” to scan it.", "err");
			return;
		}
		const permissionGranted = permissionRequest && requestedOrigin === new URL(url).origin ? await permissionRequest : false;
		if (requestId !== scanRequestId) return;
		const ready = await ensureContentScript(tab, permissionGranted);
		if (requestId !== scanRequestId) return;
		if (!ready) {
			showNotice(
				!url
					? "Cannot read the active tab URL. Reload the extension and allow its Tabs permission, then reopen the panel."
					: isWebUrl(url)
						? "Could not access this site. Click Rescan to grant site access, or check “Find images on any page” first."
						: "Chrome does not allow extensions to scan this browser page.",
				"err",
			);
			return;
		}
		const msg = {
			type: deep ? "DA_DEEP_SCAN" : "DA_SCAN",
			showExploreImages: state.prefs.showExploreImages,
			allowAnyPage: state.prefs.allowAnyPage,
			scanId: requestId,
		};
		const res = await sendTo(tabId, msg);
		if (requestId !== scanRequestId) return;
		if (!res?.ok) {
			showNotice(`Could not scan this page: ${res?.error || "unknown error"}`, "err");
			return;
		}
		state.data = res;
		state.scannedAt = Date.now();
		state.sizes = {};
		state.probe = null;
		state.renderLimit = 40;
		state.selected = new Set();
		allImages().forEach(({ img }) => {
			if (img.role !== "crop") state.selected.add(img.url);
		});
		$("#pageMeta").textContent = res.page.artist
			? `${res.page.title} | ${res.page.artist} on DeviantArt`
			: `${res.page.title} | ${new URL(url).hostname}`;
		setupRange();
		renderSummary();
		renderList();
		updateActionLabels();
		setProgress("");
		if (deep) {
			showNotice(
				res.page.portalOpened
					? "Viewer opened: extra resolution variants collected."
					: "No new image appeared. Tip: click the artwork on the page yourself, then press Rescan. The max row above is already the best quality the CDN will serve for this asset.",
				res.page.portalOpened ? "" : "warn",
			);
		} else {
			showNotice("");
		}
		loadSizes();
	} catch (error) {
		if (requestId === scanRequestId) {
			showNotice(`Could not scan this page: ${error?.message || error}`, "err");
			setProgress("");
		}
	} finally {
		if (requestId === scanRequestId) setBusy(false);
	}
}

function setRangeStatus(text, kind) {
	const s = $("#rangeStatus");
	s.textContent = text || "";
	s.className = `rangeStatus${kind ? ` ${kind}` : ""}`;
}

function openSettings() {
	chrome.tabs.create({ url: chrome.runtime.getURL("saver.html") });
}

const RESULT_PREFS = ["zipDownloads", "filenameTemplate", "rememberSaved", "minSize", "bestOnly", "smallVariants"];
const SCAN_PREFS = ["showExploreImages", "allowAnyPage"];

function initSettings() {
	$("#btnOpenSettings").addEventListener("click", openSettings);
	chrome.storage.onChanged.addListener(async (changes, area) => {
		if (area !== "local") return;
		const rescan = SCAN_PREFS.some((key) => key in changes);
		if (rescan || RESULT_PREFS.some((key) => key in changes)) await applyPrefs();
		if (rescan && state.tabId) scan(false);
	});
}

async function refreshSavedKeys() {
	try {
		state.savedKeys = state.prefs.rememberSaved ? await savedHistory.all() : new Set();
	} catch (_e) {
		state.savedKeys = new Set();
	}
	if (state.data?.assets) {
		renderSummary();
		renderList(true);
		updateActionLabels();
	}
}

async function applyPrefs() {
	try {
		const stored = await chrome.storage.local.get([...RESULT_PREFS, ...SCAN_PREFS]);
		state.prefs.zipDownloads = stored.zipDownloads !== false;
		state.prefs.filenameTemplate = stored.filenameTemplate || "";
		state.prefs.rememberSaved = stored.rememberSaved === true;
		state.prefs.minSize = Number(stored.minSize) || 0;
		state.prefs.bestOnly = stored.bestOnly === true;
		state.prefs.smallVariants = stored.smallVariants !== false;
		state.prefs.showExploreImages = stored.showExploreImages === true;
		state.prefs.allowAnyPage = stored.allowAnyPage === true;
	} catch (_e) {}
	await refreshSavedKeys();
}

function setupRange() {
	const p = state.data?.page;
	const box = $("#rangeBox");
	const show = !!(p?.isProfile && p.artist);
	box.classList.toggle("hidden", !show);
	if (!show) return;
	if (!$("#rangeFrom").value) {
		const to = new Date();
		const from = new Date(Date.now() - 30 * 86400000);
		$("#rangeTo").value = to.toISOString().slice(0, 10);
		$("#rangeFrom").value = from.toISOString().slice(0, 10);
	}
	state.range = { items: [], busy: false };
	setRangeStatus("");
	$("#btnRangeDownload").disabled = true;
	$("#btnRangeDownload").textContent = "Download";
	$("#btnRangeCopy").disabled = true;
}

async function scanRange() {
	const from = $("#rangeFrom").value;
	const to = $("#rangeTo").value;
	if (!from || !to) {
		setRangeStatus("Pick both dates first.", "warn");
		return;
	}
	if (from > to) {
		setRangeStatus("The From date is after the To date.", "warn");
		return;
	}
	const artist = state.data.page.artist;
	$("#btnRangeScan").disabled = true;
	$("#btnRangeDownload").disabled = true;
	$("#btnRangeCopy").disabled = true;
	setRangeStatus("Scanning gallery pages…");
	const res = await sendTo(state.tabId, { type: "DA_PROFILE_SCAN", artist, from, to, maxPages: 120 });
	$("#btnRangeScan").disabled = false;
	if (!res?.ok) {
		setRangeStatus(`Scan failed: ${res?.error || "unknown error"}`, "warn");
		return;
	}
	state.range = { items: res.items, busy: false };
	let extra = "";
	if (res.timedOut) extra = " (time limit reached, try a narrower range)";
	else if (res.hasMore) extra = " (page cap reached, narrow the range for completeness)";
	setRangeStatus(`${res.items.length} image(s) between ${from} and ${to} · ${res.pages} page(s) scanned${extra}`, res.items.length ? "" : "warn");
	$("#btnRangeCopy").disabled = !res.items.length;
	if (res.items.length) showRangeResults(res, from, to);
	updateRangeButton();
}

function rangeAsset(it) {
	return {
		base: it.bestUrl.split("/v1/")[0],
		shortId: "",
		id: it.id,
		ext: it.ext,
		caps: it.w && it.h ? { w: it.w, h: it.h } : null,
		bestUrl: it.bestUrl,
		bestW: it.w,
		bestH: it.h,
		bestExt: it.ext,
		downloadUrl: null,
		thumbUrl: it.thumbUrl || it.bestUrl,
		date: it.date,
		title: it.title,
		deviationUrl: it.url,
		images: [
			{
				url: it.bestUrl,
				w: it.w || 0,
				h: it.h || 0,
				exact: true,
				q: 100,
				role: "max",
				roleLabel: "max q100",
				ext: it.ext,
				tier: tierFor(it.w || 0),
			},
		],
		score: (it.w || 0) * (it.h || 0),
	};
}

function rangeEntries() {
	return (state.range?.items || []).map(rangeAsset).map((asset) => ({ img: asset.images[0], asset }));
}

function updateRangeButton() {
	if (!state.range?.items?.length) return;
	const entries = rangeEntries().filter(({ img, asset }) => meetsMinSize(img) && !isSaved(asset, img));
	$("#btnRangeDownload").disabled = !entries.length || !!state.jobId;
	$("#btnRangeDownload").textContent = `Download (${entries.length})`;
}

function showRangeResults(res, from, to) {
	const page = state.data.page;
	const assets = res.items.map(rangeAsset);
	state.data = {
		ok: true,
		page: Object.assign({}, page, { title: `Gallery ${from} \u2192 ${to}` }),
		assets,
		totalAssets: assets.length,
		truncated: false,
		rangeMode: { from, to },
	};
	state.sizes = {};
	state.renderLimit = 40;
	state.selected = new Set();
	assets.forEach((a) => {
		a.images.forEach((img) => {
			state.selected.add(img.url);
		});
	});
	$("#pageMeta").textContent = `${page.artist} \u2014 published ${from} \u2192 ${to}`;
	renderSummary();
	renderList();
	updateActionLabels();
	loadSizes();
}

function bindUi() {
	const closePanel = $("#btnClosePanel");
	if (closePanel) {
		closePanel.addEventListener("click", async () => {
			const currentWindow = await chrome.windows.getCurrent();
			await chrome.sidePanel.close({ windowId: currentWindow.id });
		});
	}
	$("#btnRescan").addEventListener("click", () => scan(false, true));
	$("#btnReveal").addEventListener("click", () => scan(true, true));
	$("#btnRangeScan").addEventListener("click", () => scanRange());
	$("#btnRangeDownload").addEventListener("click", () => {
		const entries = rangeEntries().filter(({ img }) => meetsMinSize(img));
		downloadNew(entries, `Profile range (${entries.length})`);
	});
	$("#btnRangeCopy").addEventListener("click", async () => {
		const items = state.range?.items ? state.range.items : [];
		if (!items.length) return;
		const ok = await copyText(items.map((it) => it.bestUrl).join("\n"));
		setRangeStatus(ok ? `Copied ${items.length} URLs to the clipboard.` : "Could not access the clipboard.", ok ? "" : "warn");
	});
	$("#btnBest").addEventListener("click", () => downloadEntries(pickBest(), "Download best"));
	$("#btnSelected").addEventListener("click", () => {
		const entries = visibleImages().filter(({ img }) => state.selected.has(img.url));
		downloadEntries(entries, "Download selected");
	});
	$("#btnAll").addEventListener("click", () => downloadNew(visibleImages(), "Download all"));
	$("#btnCancelJob").addEventListener("click", () => {
		if (state.jobId) sendBg({ type: "OS_CANCEL", jobId: state.jobId });
	});
	$("#btnCopy").addEventListener("click", async () => {
		const urls = visibleImages().map(({ img }) => img.url);
		if (!urls.length) return;
		const ok = await copyText(urls.join("\n"));
		showNotice(ok ? `Copied ${urls.length} URLs to the clipboard.` : "Could not access the clipboard.", ok ? "" : "warn");
	});
	$("#list").addEventListener("click", (e) => {
		const btn = e.target.closest(".iconBtn");
		if (!btn) return;
		const row = btn.closest(".row");
		const url = row?.dataset.url;
		if (!url) return;
		if (btn.classList.contains("open")) chrome.tabs.create({ url });
		else if (btn.classList.contains("copy")) copyText(url);
		else if (btn.classList.contains("dl")) {
			const entry = allImages().find(({ img }) => img.url === url);
			if (entry) downloadEntries([entry], "Download");
		}
	});
	$("#list").addEventListener("scroll", () => {
		const l = $("#list");
		if (!state.data || state.renderLimit >= state.data.assets.length) return;
		if (l.scrollTop + l.clientHeight > l.scrollHeight - 160) {
			state.renderLimit += 40;
			renderList(true);
			loadSizes();
			updateActionLabels();
		}
	});
}

chrome.runtime.onMessage.addListener((msg, sender) => {
	if (msg && msg.type === "DA_HISTORY_CHANGED") refreshSavedKeys();
	if (msg && msg.type === "DA_PROFILE_PROGRESS") {
		setRangeStatus(`Scanning page ${msg.page}… ${msg.found} match(es) so far`);
	}
	if (msg && msg.type === "DA_SCAN_PROGRESS" && sender.tab && sender.tab.id === state.tabId && msg.scanId === scanRequestId && msg.data?.ok) {
		state.data = msg.data;
		state.selected = new Set();
		allImages().forEach(({ img }) => {
			if (img.role !== "crop") state.selected.add(img.url);
		});
		$("#pageMeta").textContent = msg.data.page.artist
			? `${msg.data.page.title} | ${msg.data.page.artist} on DeviantArt`
			: `${msg.data.page.title} | ${new URL(msg.data.page.url).hostname}`;
		renderSummary();
		renderList(true);
		updateActionLabels();
		loadSizes();
		setProgress(msg.progress?.complete ? "" : `Found ${msg.progress ? msg.progress.found : msg.data.totalAssets} asset(s)…`);
	}
	if (msg && msg.type === "DA_PAGE_URL_CHANGED" && sender.tab && sender.tab.id === state.tabId && sender.tab.windowId === state.windowId) {
		state.pageUrl = msg.url || sender.tab.url || "";
		const key = `${state.tabId}:${state.pageUrl}`;
		if (key !== lastAutoScanKey) {
			lastAutoScanKey = key;
			scan(false, false);
		}
	}
});

(async function init() {
	bindUi();
	initSettings();
	initSaveChoice();
	initDiagnostics();
	const currentWindow = await chrome.windows.getCurrent();
	state.windowId = currentWindow.id;
	await applyPrefs();
	resumeActiveJob();
	resumeActiveBatch();
	const tab = await getTargetTab();
	if (!tab) {
		$("#pageMeta").textContent = "No active page found";
		showNotice("Open a web page in this window, then reopen the extension.", "warn");
		return;
	}
	state.tabId = tab.id;
	const url = tab.url || "";
	state.pageUrl = url;
	lastAutoScanKey = `${tab.id}:${url}`;
	if (!isDeviantArtUrl(url) && !isWixmpImageUrl(url) && !state.prefs.allowAnyPage) {
		$("#pageMeta").textContent = url ? "Unsupported page" : "Active tab URL unavailable";
		showNotice(
			url
				? "This page is outside DeviantArt. Enable “Find images on any page” to scan it."
				: "Cannot read the active tab URL. Reload the extension and allow its Tabs permission, then reopen the panel.",
			"err",
		);
		return;
	}
	const ready = await ensureContentScript(tab, false);
	if (!ready) {
		showNotice(
			!url
				? "Cannot read the active tab URL. Reload the extension and allow its Tabs permission, then reopen the panel."
				: isWebUrl(url)
					? "Could not access this site. Click Rescan to grant site access."
					: "Chrome does not allow extensions to scan this browser page.",
			"err",
		);
		return;
	}
	await scan(false, false);
})();

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
	if (tabId !== state.tabId || (state.windowId !== null && tab.windowId !== state.windowId)) return;
	if (tab.url) state.pageUrl = tab.url;
	if (changeInfo.status === "loading") {
		lastAutoScanKey = "";
		scanRequestId++;
		resetSizeQueue();
		setBusy(false);
		state.data = { assets: [], totalAssets: 0, page: { title: "Loading…", artist: "", downloadUrl: null } };
		state.range = { items: [], busy: false };
		state.selected = new Set();
		$("#pageMeta").textContent = "Loading active tab…";
		renderSummary();
		renderList();
		updateActionLabels();
	}
	if (changeInfo.status === "complete") {
		const url = tab.url || state.pageUrl;
		const key = `${tabId}:${url}`;
		if (key !== lastAutoScanKey) {
			lastAutoScanKey = key;
			scan(false, false);
		}
	}
});

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
	if (state.windowId === null) state.windowId = windowId;
	if (windowId !== state.windowId) return;
	const activationRequestId = ++state.activeTabChangeId;
	state.activeTabChangeId = activationRequestId;
	scanRequestId++;
	resetSizeQueue();
	setBusy(false);
	try {
		const tab = await chrome.tabs.get(tabId);
		if (activationRequestId !== state.activeTabChangeId) return;
		if (tabId !== state.tabId) {
			state.tabId = tabId;
			state.pageUrl = tab.url || "";
			state.data = { assets: [], totalAssets: 0, page: { title: "Scanning…", artist: "", downloadUrl: null } };
			state.range = { items: [], busy: false };
			state.selected = new Set();
			renderSummary();
			renderList();
			updateActionLabels();
		}
		if (tab.status === "complete") {
			const key = `${tabId}:${tab.url || ""}`;
			if (key !== lastAutoScanKey) lastAutoScanKey = key;
			scan(false, false);
		} else {
			lastAutoScanKey = "";
			$("#pageMeta").textContent = "Loading active tab…";
			showNotice("Waiting for the new page to finish loading…");
		}
	} catch (error) {
		$("#pageMeta").textContent = "Could not read the active tab";
		showNotice(`Could not open the active tab: ${error?.message || error}`, "err");
	}
});
