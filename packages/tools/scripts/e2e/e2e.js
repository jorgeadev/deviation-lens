// Drives the extension in real Chrome against live DeviantArt pages: scanning, downloads, ZIP files, settings,
// templates, history, and profile ranges. Every check is an assertion, so the script exits non-zero on the first failure.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const puppeteer = require("puppeteer-core");
const { parseZip } = require("../lib/zip-reader");

const TOOLS_DIR = path.resolve(__dirname, "../..");
// Set DEVIATION_LENS_EXT to an extracted release archive to test exactly what will be published.
const EXT = process.env.DEVIATION_LENS_EXT ? path.resolve(process.env.DEVIATION_LENS_EXT) : path.resolve(TOOLS_DIR, "..", "..", "apps", "extension");
const OUT = path.join(TOOLS_DIR, "out");
const DL = path.join(OUT, "downloads-zip");
const PROFILE = path.join(OUT, "profile-zip");
const PAGE = "https://www.deviantart.com/dutteart/art/Forest-Hobbit-Home-1383355420";
// This deviation offers an original download, and exposes a higher-quality image than the page displays.
const PAGE_WITH_ORIGINAL = "https://www.deviantart.com/nachr/art/Hobbit-Hole-1079563018";
// A paid artwork. Its preview is served from /u/ on the image host, where other artwork is served from /f/.
const PAGE_PAID = "https://www.deviantart.com/velvetmagicmist/art/Pink-petals-and-golden-skies-1408573459";
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const MISSING_IMAGE = "https://images-wixmp-ed30a86b8c4ca887773594c2.wixmp.com/f/00000000-0000-0000-0000-000000000000/does-not-exist.png";

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout, label, interval = 300) {
	const t0 = Date.now();
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${label}`);
		await sleep(interval);
	}
}

function findChrome() {
	const base = path.join(TOOLS_DIR, "browsers", "chrome");
	if (fs.existsSync(base)) {
		for (const d of fs.readdirSync(base)) {
			const p = path.join(base, d, "chrome-win64", "chrome.exe");
			if (fs.existsSync(p)) return p;
		}
	}
	return CHROME;
}

const downloads = (popup) => popup.evaluate(() => new Promise((res) => chrome.downloads.search({}, res)));

// Waits until a new download has settled, then returns it. `known` holds ids seen by earlier scenarios.
async function nextDownload(popup, known, label) {
	const item = await waitFor(
		async () => {
			const fresh = (await downloads(popup)).filter((d) => !known.has(d.id));
			const bad = fresh.find((d) => d.state === "interrupted");
			if (bad) throw new Error(`${label}: download interrupted: ${bad.error}`);
			return fresh.find((d) => d.state === "complete") || null;
		},
		180000,
		label,
	);
	known.add(item.id);
	return item;
}

async function rememberExisting(popup, known) {
	for (const d of await downloads(popup)) known.add(d.id);
}

function parseCsv(buffer) {
	const text = buffer.toString("utf8");
	assert.equal(text.charCodeAt(0), 0xfeff, "manifest starts with a byte order mark");
	const rows = text
		.slice(1)
		.trimEnd()
		.split("\r\n")
		.map((line) => line.slice(1, -1).split('","'));
	const [header, ...body] = rows;
	return body.map((cells) => Object.fromEntries(header.map((name, i) => [name, cells[i]])));
}

function isImage(data) {
	const hex = data.subarray(0, 4).toString("hex");
	return hex.startsWith("ffd8") || hex === "89504e47" || data.subarray(0, 4).toString() === "RIFF" || data.subarray(0, 3).toString() === "GIF";
}

// The panel scans the active tab. Opened as a tab it would scan itself, so the artwork tab is brought back to the front,
// which matches the real side panel sitting beside the page.
async function openPanel(browser, extId, artworkTab) {
	const popup = await browser.newPage();
	await popup.goto(`chrome-extension://${extId}/sidepanel.html`, { waitUntil: "domcontentloaded", timeout: 30000 });
	await sleep(500);
	await artworkTab.bringToFront();
	return popup;
}

const rowCount = (popup) => popup.evaluate(() => document.querySelectorAll(".row").length);
const waitForRows = (popup) => waitFor(async () => (await rowCount(popup)) || null, 30000, "panel rows");
const setPrefs = (popup, prefs) => popup.evaluate((value) => chrome.storage.local.set(value), prefs);
const click = (popup, selector) => popup.evaluate((s) => document.querySelector(s).click(), selector);
const text = (popup, selector) => popup.evaluate((s) => document.querySelector(s).textContent, selector);

const sendMessage = (popup, message) => popup.evaluate((m) => chrome.runtime.sendMessage(m), message);

async function zipJob(popup, items, zipName) {
	const res = await sendMessage(popup, { type: "DA_DOWNLOAD_ZIP", items, zipName });
	assert.ok(res?.ok, `job started: ${JSON.stringify(res)}`);
	return res.jobId;
}

const jobFinished = (popup, jobId) =>
	waitFor(
		async () => {
			const st = await sendMessage(popup, { type: "OS_STATUS", jobId });
			return st?.finished ? st : null;
		},
		180000,
		"job finished",
	);

(async () => {
	for (const dir of [PROFILE, DL]) fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(DL, { recursive: true });
	// Set through a profile preference: the DevTools download override would ignore the file names chosen by the extension.
	fs.mkdirSync(path.join(PROFILE, "Default"), { recursive: true });
	fs.writeFileSync(
		path.join(PROFILE, "Default", "Preferences"),
		JSON.stringify({ download: { default_directory: DL, prompt_for_download: false } }),
	);
	const browser = await puppeteer.launch({
		executablePath: findChrome(),
		headless: true,
		args: [
			"--no-sandbox",
			"--disable-gpu",
			"--disable-blink-features=AutomationControlled",
			"--enable-unsafe-extension-debugging",
			`--disable-extensions-except=${EXT}`,
			`--load-extension=${EXT}`,
			`--user-data-dir=${PROFILE}`,
		],
	});
	try {
		const sw = await browser.waitForTarget((t) => t.type() === "service_worker" && t.url().startsWith("chrome-extension://"), { timeout: 15000 });
		const extId = new URL(sw.url()).host;

		const tab = await browser.newPage();
		await tab.goto(PAGE, { waitUntil: "networkidle2", timeout: 90000 });
		await sleep(2500);
		log("page:", await tab.title());
		let popup = await openPanel(browser, extId, tab);
		const rows = await waitForRows(popup);
		assert.ok(rows >= 2, `need several variants to test a ZIP, found ${rows}`);
		log("rows:", rows);
		const known = new Set();
		await rememberExisting(popup, known);

		// ---- The first download asks where files should go, and cancelling that saves nothing.
		const saveMode = () => popup.evaluate(() => chrome.storage.local.get("saveMode").then((s) => s.saveMode));
		const choiceOpen = () => popup.evaluate(() => document.querySelector("#saveChoice").open);
		assert.equal(
			await popup.evaluate(() => !document.querySelector("#btnFolder") && !!document.querySelector("#btnOpenSettings")),
			true,
			"gear replaces the folder button",
		);
		assert.equal(await saveMode(), undefined, "no location is chosen on a new install");
		for (const button of ["#btnAll", "#btnBest"]) {
			await click(popup, button);
			await waitFor(choiceOpen, 5000, `location choice after ${button}`);
			await click(popup, "#btnChoiceCancel");
			await waitFor(async () => !(await choiceOpen()), 5000, "choice to close");
		}
		await sleep(800);
		assert.equal((await downloads(popup)).length, 0, "cancelling the choice saves nothing");
		assert.equal(await saveMode(), undefined, "cancelling does not store a choice");
		await click(popup, "#btnAll");
		await waitFor(choiceOpen, 5000, "location choice");
		await click(popup, "#btnChoiceDefault");
		assert.equal(await waitFor(saveMode, 5000, "stored choice"), "default", "the choice is stored");
		log("PASS first-download choice: cancel saves nothing, a choice is stored and continues the download");

		// ---- Download all makes exactly one ZIP.
		const allZip = await nextDownload(popup, known, "Download all ZIP");
		assert.equal(await choiceOpen(), false, "the choice is not shown again");
		log("zip:", path.basename(allZip.filename), allZip.fileSize);
		assert.match(allZip.filename, /\.zip$/, "Download all saves a .zip");
		assert.match(path.dirname(allZip.filename), /DeviantArt$/, "ZIP is saved in the DeviantArt folder");
		assert.match(path.basename(allZip.filename), /^dutteart_.+_\d+-images_\d{4}-\d{2}-\d{2}\.zip$/i, "ZIP is named after the artist and page");
		await waitFor(async () => /Saved \d+ image/.test(await text(popup, "#progress")), 10000, "completion message");
		log("progress:", await text(popup, "#progress"));
		await sleep(1500);
		assert.equal((await downloads(popup)).filter((d) => !known.has(d.id)).length, 0, "no separate image downloads were started");
		const files = parseZip(fs.readFileSync(allZip.filename));
		const manifestFile = files.find((f) => f.name === "manifest.csv");
		assert.ok(manifestFile, "ZIP contains manifest.csv");
		const images = files.filter((f) => f.name !== "manifest.csv");
		for (const image of images) {
			assert.equal(image.method, 0, "images are stored, not recompressed");
			assert.ok(isImage(image.data), `${image.name} has image contents`);
		}
		const rowsNow = await rowCount(popup);
		const manifest = parseCsv(manifestFile.data);
		assert.equal(manifest.length, rowsNow, "manifest has a row per visible image");
		const saved = manifest.filter((r) => r.status === "saved");
		assert.equal(images.length, saved.length, "every saved manifest row has a file");
		assert.ok(images.length >= 1, "ZIP has at least one image");
		for (const row of manifest) {
			assert.ok(!/token=/.test(row.image_url), "manifest does not keep access tokens");
			assert.match(row.source_page, /deviantart\.com/, "manifest links to the source page");
			assert.equal(row.artist.toLowerCase(), "dutteart", "manifest names the artist");
		}
		log(`PASS Download all: ${images.length} image(s) and a manifest in one ZIP`);

		// ---- Download best stays a plain image.
		await click(popup, "#btnBest");
		const best = await nextDownload(popup, known, "Download best");
		assert.equal(await choiceOpen(), false, "single files do not ask again");
		assert.doesNotMatch(best.filename, /\.zip$/, "Download best is not zipped");
		assert.ok(isImage(fs.readFileSync(best.filename)), "Download best saved an image");
		log("PASS Download best: plain file", path.basename(best.filename));

		// ---- The list scrolls inside the panel, and Reveal full stays on the same artwork.
		const scrollState = () =>
			popup.evaluate(() => {
				const page = document.scrollingElement;
				const list = document.querySelector("#list");
				return { outer: page.scrollHeight > page.clientHeight + 1, inner: list.scrollHeight > list.clientHeight + 1 };
			});
		assert.equal((await scrollState()).outer, false, "the panel has no outer scrollbar");
		assert.match(await text(popup, "#list"), /Showing 1 of 1 asset/i, "the list counts its assets");
		const urlBeforeReveal = tab.url();
		await click(popup, "#btnReveal");
		await sleep(500);
		await waitFor(async () => (await text(popup, "#btnReveal")) === "Reveal full" && (await rowCount(popup)) > 0, 60000, "Reveal full to finish");
		assert.equal(tab.url(), urlBeforeReveal, "Reveal full stays on the same page");
		log("PASS scrolling and Reveal full:", await rowCount(popup), "rows");

		const goodUrl = await popup.evaluate(() => document.querySelector('.row[data-role="max"], .row[data-role="scaled"], .row').dataset.url);
		const smallUrls = await popup.evaluate(() => Array.from(document.querySelectorAll(".row")).map((r) => r.dataset.url));

		// ---- One failed image does not lose the rest.
		const partial = await jobFinished(
			popup,
			await zipJob(
				popup,
				[
					{ url: goodUrl, filename: "same.png", folder: "DeviantArt", meta: { title: "=HYPERLINK(1)", artist: "a" } },
					{ url: goodUrl, filename: "same.png", folder: "DeviantArt", meta: { title: "dup", artist: "a" } },
					{ url: MISSING_IMAGE, filename: "missing.png", folder: "DeviantArt", meta: { title: "gone", artist: "a" } },
				],
				"partial.zip",
			),
		);
		assert.equal(partial.done, 2, "two images fetched");
		assert.equal(partial.failed, 1, "one image failed");
		assert.equal(partial.failedItems[0].url, MISSING_IMAGE, "failed image is returned for retry");
		const partialZip = await nextDownload(popup, known, "partial ZIP");
		const partialFiles = parseZip(fs.readFileSync(partialZip.filename));
		assert.deepEqual(partialFiles.map((f) => f.name).sort(), ["manifest.csv", "same (2).png", "same.png"], "duplicate names are numbered");
		const partialManifest = parseCsv(partialFiles.find((f) => f.name === "manifest.csv").data);
		assert.equal(partialManifest.find((r) => r.status === "failed").title, "gone", "failure is listed in the manifest");
		assert.equal(partialManifest[0].title, "'=HYPERLINK(1)", "formula-like titles are neutralised");
		log("PASS partial failure:", partial.firstError);

		// ---- If nothing can be fetched, no ZIP is saved.
		const failed = await jobFinished(
			popup,
			await zipJob(popup, [{ url: MISSING_IMAGE, filename: "x.png", folder: "DeviantArt", meta: {} }], "none.zip"),
		);
		assert.ok(failed.error, "all-failed job reports an error");
		await sleep(1000);
		assert.equal((await downloads(popup)).filter((d) => !known.has(d.id)).length, 0, "all-failed job saves nothing");
		log("PASS all failed:", failed.error);

		// ---- Cancelling stops the job and saves nothing.
		const many = Array.from({ length: 30 }, (_, i) => ({ url: goodUrl, filename: `c${i}.png`, folder: "DeviantArt", meta: {} }));
		const cancelId = await zipJob(popup, many, "cancelled.zip");
		await sleep(600);
		await sendMessage(popup, { type: "OS_CANCEL", jobId: cancelId });
		const cancelled = await jobFinished(popup, cancelId);
		assert.equal(cancelled.cancelled, true, "job reports cancelled");
		assert.ok(cancelled.done < many.length, "job stopped early");
		await sleep(1000);
		assert.equal((await downloads(popup)).filter((d) => !known.has(d.id)).length, 0, "cancelled job saves nothing");
		log(`PASS cancel: stopped after ${cancelled.done}/${many.length}`);

		// ---- A job survives the panel closing, and a reopened panel picks it back up.
		const resumed = Array.from({ length: 12 }, (_, i) => ({ url: goodUrl, filename: `r${i}.png`, folder: "DeviantArt", meta: {} }));
		await zipJob(popup, resumed, "resumed.zip");
		await popup.close();
		await sleep(500);
		popup = await openPanel(browser, extId, tab);
		await waitFor(
			() => popup.evaluate(() => !document.querySelector("#btnCancelJob").classList.contains("hidden")),
			10000,
			"Cancel shown after reopening",
		);
		const resumedZip = await nextDownload(popup, known, "ZIP after reopening the panel");
		assert.equal(parseZip(fs.readFileSync(resumedZip.filename)).length, resumed.length + 1, "resumed ZIP is complete");
		await waitFor(
			() => popup.evaluate(() => document.querySelector("#btnCancelJob").classList.contains("hidden")),
			10000,
			"Cancel hidden after finishing",
		);
		log("PASS panel closed mid-job");
		await waitForRows(popup);

		// ---- The panel's own controls: the failure notice, its retry button, and Cancel.
		await popup.evaluate(
			(good, missing) =>
				startBatch(
					[
						{ url: good, filename: "ui-good.png", folder: "DeviantArt", meta: {} },
						{ url: missing, filename: "ui-missing.png", folder: "DeviantArt", meta: {} },
					],
					"UI test",
				),
			goodUrl,
			MISSING_IMAGE,
		);
		await nextDownload(popup, known, "ZIP from the panel with one bad image");
		await waitFor(() => popup.evaluate(() => !!document.querySelector("#notice .noticeAction")), 15000, "retry button");
		assert.match(await text(popup, "#notice"), /1 image\(s\) could not be added/, "panel reports the failure");
		await click(popup, "#notice .noticeAction");
		// The browser accepts the separate download and reports the 404 on the download itself. That must count as a failure.
		await waitFor(async () => /done: 1\/1 · 1 failed/.test(await text(popup, "#progress")), 30000, "retry reported as failed");
		assert.ok(
			(await downloads(popup)).some((d) => !known.has(d.id) && d.state === "interrupted"),
			"the retried download was interrupted",
		);
		// A missing file is a link problem, so the panel first looks for a fresh link; there is none for this one.
		await waitFor(async () => /Download failed\./.test(await text(popup, "#notice")), 15000, "failure notice");
		assert.match(await text(popup, "#notice"), /Download failed\. The file is no longer at that address/, "the failure is explained");
		assert.equal(await text(popup, "#notice .noticeAction"), "Rescan", "an expired or missing link offers Rescan");
		for (const d of await downloads(popup)) known.add(d.id);
		log("PASS panel failure notice and retry:", await text(popup, "#progress"));

		// ---- A download button with nothing to download says so instead of doing nothing.
		await popup.evaluate(() => downloadEntries([], "Download best"));
		assert.match(await text(popup, "#notice"), /Nothing to download/, "an empty download explains itself");
		assert.equal(await text(popup, "#notice .noticeAction"), "Rescan", "an empty download offers Rescan");
		await popup.evaluate(() => showNotice(""));
		log("PASS empty download explains itself");

		// ---- Expired links: renewed before downloading from an old scan, and retried once after a refusal.
		const tokenUrl = await popup.evaluate(() =>
			Array.from(document.querySelectorAll(".row"))
				.map((r) => r.dataset.url)
				.find((u) => /[?&]token=/.test(u)),
		);
		if (!tokenUrl) {
			log("SKIP expired links: no row on this page has a token");
		} else {
			const expiredUrl = tokenUrl.replace(/([?&]token=)[^&]+/, "$1expired");
			const expiredItem = [{ url: expiredUrl, filename: "expired.png", folder: "DeviantArt", meta: {} }];
			const newDownloads = async () => (await downloads(popup)).filter((d) => !known.has(d.id));
			// The image host has to refuse the bad token, or there is nothing to recover from.
			const refused = await sendMessage(popup, { type: "DA_PROBE", url: expiredUrl });
			if (refused.ok) {
				log("SKIP expired links: the image host accepted a bad token", refused.status);
			} else {
				await popup.evaluate((items) => startBatch(items, "Expired", { separateFiles: true }), expiredItem);
				await waitFor(async () => /^done: 1\/1$/.test(await text(popup, "#progress")), 30000, "retry with a fresh link");
				const settled = await waitFor(
					async () => {
						const list = await newDownloads();
						return list.some((d) => d.state === "complete") && list.every((d) => d.state !== "in_progress") ? list : null;
					},
					30000,
					"expired downloads to settle",
				);
				assert.ok(
					settled.some((d) => d.state === "interrupted"),
					"the expired link failed first",
				);
				assert.ok(isImage(fs.readFileSync(settled.find((d) => d.state === "complete").filename)), "the retry saved the image");
				for (const d of settled) known.add(d.id);
				log("PASS expired link retried with a fresh one");

				await popup.evaluate(() => {
					state.scannedAt = 0;
				});
				await popup.evaluate((items) => startBatch(items, "Old scan", { separateFiles: true }), expiredItem);
				const fromOldScan = await waitFor(
					async () => {
						const list = await newDownloads();
						return list.length && list.every((d) => d.state !== "in_progress") ? list : null;
					},
					30000,
					"download from an old scan",
				);
				assert.deepEqual(
					fromOldScan.map((d) => d.state),
					["complete"],
					"links from an old scan are renewed before downloading",
				);
				for (const d of fromOldScan) known.add(d.id);
				log("PASS links from an old scan are renewed first");
			}
		}

		// ---- Batches are kept in session storage, so a worker that stopped mid-batch finishes it when it starts again.
		// Puppeteer cannot stop an extension worker reliably, so the test leaves the record a stopped worker leaves behind
		// (one item being started, the rest queued) and runs the startup step.
		const workerTarget = await browser.waitForTarget((t) => t.type() === "service_worker" && t.url().startsWith(`chrome-extension://${extId}/`), {
			timeout: 15000,
		});
		const restartItems = smallUrls.slice(0, 3).map((url, i) => ({ url, filename: `restart${i}.png`, folder: "DeviantArt", meta: {} }));
		const restartedId = await (await workerTarget.worker()).evaluate(async (items) => {
			const st = await newBatch(items.slice(1));
			await updateBatch(st.id, (s) => {
				s.total = items.length;
				s.currentItem = items[0];
				s.current = items[0].filename;
			});
			await resumeBatches();
			return st.id;
		}, restartItems);
		assert.equal((await sendMessage(popup, { type: "DA_ACTIVE_BATCH" })).batchId, restartedId, "the resumed batch is reported as active");
		await popup.evaluate((id) => {
			state.batchId = id;
			state.batchOptions = null;
			pollBatch();
		}, restartedId);
		await waitFor(async () => /^done: 3\/3 · 1 failed$/.test(await text(popup, "#progress")), 30000, "resumed batch to finish");
		assert.match(await text(popup, "#notice"), /restarted while starting this download/, "the interrupted item is reported");
		assert.equal(await text(popup, "#notice .noticeAction"), "Retry failed", "the interrupted item can be retried");
		const resumedFiles = await waitFor(
			async () => {
				const list = (await downloads(popup)).filter((d) => !known.has(d.id));
				return list.length === 2 && list.every((d) => d.state === "complete") ? list : null;
			},
			30000,
			"resumed downloads",
		);
		for (const d of resumedFiles) known.add(d.id);
		await popup.evaluate(() => showNotice(""));
		log("PASS a batch left by a stopped worker is finished on restart");

		await popup.evaluate(
			(good) =>
				startBatch(
					Array.from({ length: 30 }, (_, i) => ({ url: good, filename: `u${i}.png`, folder: "DeviantArt", meta: {} })),
					"UI test",
				),
			goodUrl,
		);
		await waitFor(() => popup.evaluate(() => !document.querySelector("#btnCancelJob").classList.contains("hidden")), 5000, "Cancel button");
		assert.equal(await popup.evaluate(() => document.querySelector("#btnAll").disabled), true, "Download all is disabled during a job");
		await click(popup, "#btnCancelJob");
		await waitFor(async () => /cancelled/.test(await text(popup, "#progress")), 15000, "cancelled message");
		assert.equal(await popup.evaluate(() => document.querySelector("#btnAll").disabled), false, "Download all is enabled again");
		await sleep(800);
		assert.equal((await downloads(popup)).filter((d) => !known.has(d.id)).length, 0, "Cancel button saves nothing");
		log("PASS panel Cancel button");

		// ---- The settings page opens from the gear and controls the results, with a custom dropdown.
		const before = await rowCount(popup);
		await click(popup, "#btnOpenSettings");
		const settingsTarget = await browser.waitForTarget((t) => t.url().endsWith("/saver.html"), { timeout: 10000 });
		const settings = await settingsTarget.page();
		await settings.waitForSelector("#minSizeDropdown .dropdownButton");
		const stored = (key) => settings.evaluate((k) => chrome.storage.local.get(k).then((s) => s[k]), key);
		assert.equal(await settings.evaluate(() => document.querySelectorAll("select").length), 0, "no native dropdowns");
		await settings.click("#minSizeDropdown .dropdownButton");
		assert.equal(
			await settings.evaluate(() => document.querySelector("#minSizeDropdown .dropdownList").classList.contains("hidden")),
			false,
			"dropdown opens",
		);
		await settings.screenshot({ path: path.join(OUT, "settings_dropdown.png"), fullPage: true });
		const options = await settings.$$("#minSizeDropdown .dropdownOption");
		assert.equal(options.length, 5, "all sizes are offered");
		await options[4].click();
		assert.equal(await waitFor(() => stored("minSize"), 3000, "stored size"), 3840, "mouse selection is saved");
		assert.equal(
			await settings.evaluate(() => document.querySelector("#minSizeDropdown .dropdownValue").textContent),
			"4K+",
			"dropdown shows the choice",
		);
		await settings.focus("#minSizeDropdown .dropdownButton");
		await settings.keyboard.press("Enter");
		await settings.keyboard.press("Home");
		await settings.keyboard.press("ArrowDown");
		await settings.keyboard.press("Escape");
		assert.equal(await stored("minSize"), 3840, "Escape keeps the old value");
		await settings.keyboard.press("ArrowDown");
		await settings.keyboard.press("Home");
		await settings.keyboard.press("Enter");
		await waitFor(async () => (await stored("minSize")) === 0, 3000, "keyboard selection");
		assert.equal(
			await settings.evaluate(() => document.querySelector('[role="combobox"]').getAttribute("aria-expanded")),
			"false",
			"dropdown closes after choosing",
		);
		for (const id of ["chkBestOnly", "chkSmallVariants", "chkExplore", "chkAnyPage", "chkZip", "chkRemember"]) {
			assert.ok(await settings.$(`#${id}`), `${id} is on the settings page`);
		}
		const about = await settings.evaluate(() => ({
			version: document.querySelector("#aboutVersion").textContent,
			href: document.querySelector("#linkChangelog").href,
		}));
		assert.match(about.version, /^\d+\.\d+\.\d+/, "settings shows the version");
		assert.match(about.href, /\/changelog\.html$/, "settings links to the changelog");
		await settings.screenshot({ path: path.join(OUT, "settings_page.png"), fullPage: true });
		await settings.close();
		await tab.bringToFront();
		await waitForRows(popup);
		assert.equal(await rowCount(popup), before, "panel returns with every image");
		log("PASS settings page: gear opens it, custom dropdown works by mouse and keyboard");

		// ---- Settings reach the open panel without touching it.
		await setPrefs(popup, { minSize: 3840 });
		await sleep(400);
		const filtered = await rowCount(popup);
		assert.ok(filtered < before, "4K+ filter hides smaller images");
		if (!filtered) assert.match(await text(popup, "#list"), /No images match your filters/, "empty filter explains itself");
		assert.match(await text(popup, "#summary"), /Filters: 4K\+ only/, "panel says a filter is active");
		await setPrefs(popup, { minSize: 0 });
		await sleep(400);
		assert.equal(await rowCount(popup), before, "clearing the filter restores rows");
		await setPrefs(popup, { smallVariants: false });
		await sleep(400);
		const withoutSmall = await rowCount(popup);
		assert.ok(withoutSmall < before, "turning off Small variants hides rows");
		assert.match(await text(popup, "#summary"), /small variants hidden/, "panel says small variants are hidden");
		await setPrefs(popup, { smallVariants: true });
		await sleep(400);
		assert.equal(await rowCount(popup), before, "turning Small variants back on restores rows");
		assert.doesNotMatch(await text(popup, "#summary"), /Filters:/, "no filter note without filters");
		log(`PASS live settings: 4K+ ${before} -> ${filtered} rows, no small variants -> ${withoutSmall}`);

		// ---- Filename templates create folders inside the ZIP.
		await setPrefs(popup, { filenameTemplate: "{artist}/{width}x{height}_{title}" });
		await sleep(300);
		await click(popup, "#btnAll");
		const templated = parseZip(fs.readFileSync((await nextDownload(popup, known, "templated ZIP")).filename));
		const templatedNames = templated.map((f) => f.name).filter((n) => n !== "manifest.csv");
		for (const name of templatedNames) assert.match(name, /^dutteart\/\d+x\d+_.+\.\w+$/i, `template applied to ${name}`);
		log("PASS template:", templatedNames[0]);
		await setPrefs(popup, { filenameTemplate: "{artist}/{title}" });
		await sleep(300);
		await click(popup, "#btnBest");
		const templatedBest = await nextDownload(popup, known, "templated single file");
		assert.match(templatedBest.filename.replaceAll("\\", "/"), /DeviantArt\/dutteart\/[^/]+$/i, "template folders apply to single files");
		log("PASS template on a single file:", templatedBest.filename.split(/[/\\]/).slice(-3).join("/"));
		await setPrefs(popup, { filenameTemplate: "" });
		await sleep(300);

		// ---- With the ZIP setting off, separate files come back.
		await setPrefs(popup, { zipDownloads: false });
		await sleep(300);
		const visible = await rowCount(popup);
		await click(popup, "#btnAll");
		await waitFor(
			async () => (await downloads(popup)).filter((d) => !known.has(d.id) && d.state === "complete").length >= visible,
			180000,
			"separate files",
		);
		const separate = (await downloads(popup)).filter((d) => !known.has(d.id));
		for (const d of separate) {
			known.add(d.id);
			assert.doesNotMatch(d.filename, /\.zip$/, "no ZIP when the setting is off");
		}
		log(`PASS ZIP off: ${separate.length} separate files`);
		await setPrefs(popup, { zipDownloads: true });
		await sleep(300);

		// ---- History is opt-in: nothing was recorded by any download above.
		const historyCount = () => popup.evaluate(() => globalThis.DeviationLens.history.count());
		assert.equal(await historyCount(), 0, "nothing is recorded while the setting is off");
		await setPrefs(popup, { rememberSaved: true });
		await sleep(300);
		assert.equal(await popup.evaluate(() => document.querySelectorAll(".chip.saved").length), 0, "no Saved chips yet");
		await click(popup, "#btnBest");
		await nextDownload(popup, known, "best with history on");
		await waitFor(() => popup.evaluate(() => document.querySelectorAll(".chip.saved").length > 0), 15000, "Saved chips");
		assert.equal(await historyCount(), 1, "one artwork recorded");
		await click(popup, "#btnAll");
		await waitFor(async () => /already saved/.test(await text(popup, "#notice")), 5000, "already-saved notice");
		await sleep(1500);
		assert.equal((await downloads(popup)).filter((d) => !known.has(d.id)).length, 0, "Download all skips saved artwork");
		assert.equal(await text(popup, "#notice .noticeAction"), "Download anyway", "saved artwork can still be downloaded in bulk");
		log("notice:", await text(popup, "#notice"));
		await click(popup, "#btnBest");
		await nextDownload(popup, known, "explicit re-download");
		log("PASS history: recorded, marked, skipped in bulk, still available explicitly");

		// ---- A failed save is not recorded as saved.
		await popup.evaluate(() => globalThis.DeviationLens.history.clear());
		await jobFinished(
			popup,
			await zipJob(popup, [{ url: MISSING_IMAGE, filename: "x.png", folder: "DeviantArt", meta: { historyKey: "never-saved" } }], "none.zip"),
		);
		assert.equal(await historyCount(), 0, "failed images are not remembered");
		await setPrefs(popup, { rememberSaved: false });
		await sleep(300);
		log("PASS failed saves are not remembered");

		// ---- Custom folder mode writes from the offscreen document. An origin-private folder stands in for a picked one.
		await popup.evaluate(async () => {
			const root = await navigator.storage.getDirectory();
			await new Promise((resolve, reject) => {
				const req = indexedDB.open("da-image-hunter", 1);
				req.onupgradeneeded = () => req.result.createObjectStore("handles");
				req.onerror = () => reject(req.error);
				req.onsuccess = () => {
					const tx = req.result.transaction("handles", "readwrite");
					tx.objectStore("handles").put(root, "folder");
					tx.oncomplete = () => {
						req.result.close();
						resolve();
					};
					tx.onerror = () => reject(tx.error);
				};
			});
			await chrome.storage.local.set({ saveMode: "custom", folderName: "test" });
		});
		const customItems = smallUrls.slice(0, 2).map((url, i) => ({ url, filename: `custom${i}.png`, folder: "DeviantArt", meta: {} }));
		for (const round of [1, 2]) {
			const st = await jobFinished(popup, await zipJob(popup, customItems, "custom.zip"));
			assert.equal(st.error, "", `custom folder write ${round}: ${st.error}`);
		}
		const customNames = await popup.evaluate(async () => {
			const root = await navigator.storage.getDirectory();
			const names = [];
			for await (const name of root.keys()) names.push(name);
			return names.sort();
		});
		assert.deepEqual(customNames, ["custom (2).zip", "custom.zip"], "custom folder keeps both ZIPs rather than overwriting");
		const customBytes = await popup.evaluate(async () => {
			const root = await navigator.storage.getDirectory();
			const file = await (await root.getFileHandle("custom.zip")).getFile();
			return Array.from(new Uint8Array(await file.arrayBuffer()));
		});
		assert.equal(parseZip(Buffer.from(customBytes)).length, customItems.length + 1, "custom folder ZIP is complete");
		assert.equal((await downloads(popup)).filter((d) => !known.has(d.id)).length, 0, "custom mode does not use the downloads API");
		log("PASS custom folder: ZIP written from the offscreen document without overwriting");

		// ---- A chosen folder that was deleted is caught before downloading, with a way to choose again.
		await popup.evaluate(async () => {
			const root = await navigator.storage.getDirectory();
			const gone = await root.getDirectoryHandle("gone-folder", { create: true });
			await globalThis.DeviationLens.folder.setFolderHandle(gone);
			await root.removeEntry("gone-folder");
		});
		await popup.evaluate((url) => startBatch([{ url, filename: "gone.png", folder: "DeviantArt", meta: {} }], "Gone folder"), goodUrl);
		await waitFor(async () => /moved or deleted/.test(await text(popup, "#notice")), 10000, "deleted folder notice");
		assert.equal(await text(popup, "#notice .noticeAction"), "Change save location", "a deleted folder offers another location");
		await click(popup, "#notice .noticeAction");
		await waitFor(() => popup.evaluate(() => document.querySelector("#saveChoice").open), 5000, "location choice from the notice");
		await click(popup, "#btnChoiceDefault");
		await waitFor(async () => /Save location changed/.test(await text(popup, "#notice")), 5000, "location changed notice");
		assert.equal(await saveMode(), "default", "the new choice is stored");
		log("PASS deleted custom folder: explained, and the location can be changed from the panel");

		// ---- The download check finds the same problem, and Reset returns download settings to a new install's.
		await popup.evaluate(async () => {
			const root = await navigator.storage.getDirectory();
			const gone = await root.getDirectoryHandle("gone-again", { create: true });
			await globalThis.DeviationLens.folder.setFolderHandle(gone);
			await root.removeEntry("gone-again");
			await chrome.storage.local.set({ saveMode: "custom", folderName: "gone-again" });
		});
		await click(popup, "#btnDiag");
		await waitFor(() => popup.evaluate(() => !document.querySelector("#btnDiagCopy").disabled), 30000, "download check");
		const checkText = await text(popup, "#diagList");
		assert.match(checkText, /Save location · Problem.*moved or deleted/, "the check finds the deleted folder");
		for (const line of [/Extension background · OK/, /Page connection · OK/, /Image server · OK/])
			assert.match(checkText, line, `the check reports ${line.source}`);
		const checkReport = await popup.evaluate(() => diagReport);
		assert.match(checkReport, /\[Problem\] Save location/, "the report lists the problem");
		assert.doesNotMatch(checkReport, /token=|wixmp/i, "the report leaves out image links");
		const help = await popup.evaluate(() => ({
			visible: !document.querySelector("#diagHelp").classList.contains("hidden"),
			email: document.querySelector("#linkDiagEmail").href,
			store: document.querySelector("#linkDiagStore").href,
		}));
		assert.equal(help.visible, true, "the ways to send the report appear after the check");
		assert.match(help.email, /^mailto:deviationlens@gmail\.com\?subject=/, "Email the report writes to the support address");
		const emailBody = new URL(help.email).searchParams.get("body") || "";
		assert.match(emailBody, /\[Problem\] Save location/, "the email contains the report");
		assert.doesNotMatch(help.email, /token|wixmp/i, "the email leaves out image links");
		assert.match(help.store, /chromewebstore\.google\.com\/detail\/deviation-lens\/[a-z]+\/support$/, "the store link opens the Support tab");
		await click(popup, "#btnDiagReset");
		await waitFor(async () => /were reset/.test(await text(popup, "#diagStatus")), 30000, "reset");
		assert.equal(await saveMode(), undefined, "reset forgets the save location");
		assert.equal(
			await popup.evaluate(() => globalThis.DeviationLens.folder.getFolderHandle().then((h) => !!h)),
			false,
			"reset forgets the folder",
		);
		assert.match(await text(popup, "#diagList"), /Save location · OK.*Not chosen yet/, "the check runs again after the reset");
		await click(popup, "#btnDiagClose");
		await setPrefs(popup, { saveMode: "default" });
		log("PASS download check and reset");

		// ---- Choosing a folder at the first download writes there. The picker is replaced, as a test cannot operate it.
		await popup.evaluate(() => {
			window.showDirectoryPicker = () => navigator.storage.getDirectory();
			return chrome.storage.local.remove("saveMode");
		});
		await sleep(300);
		await click(popup, "#btnAll");
		await waitFor(choiceOpen, 5000, "choice for a folder");
		await click(popup, "#btnChoiceFolder");
		await waitFor(async () => (await saveMode()) === "custom", 5000, "folder choice stored");
		const pickedFolderZip = await waitFor(
			() =>
				popup.evaluate(async () => {
					const root = await navigator.storage.getDirectory();
					for await (const name of root.keys()) if (/^dutteart_.+\.zip$/i.test(name)) return name;
					return null;
				}),
			60000,
			"ZIP in the chosen folder",
		);
		assert.equal((await downloads(popup)).filter((d) => !known.has(d.id)).length, 0, "the chosen folder does not use the downloads API");
		log("PASS folder chosen at first download:", pickedFolderZip);
		await waitFor(() => popup.evaluate(() => !state.jobId), 30000, "folder job to finish");

		// ---- A closed picker keeps the choice open.
		await popup.evaluate(() => {
			window.showDirectoryPicker = () => Promise.reject(new DOMException("closed", "AbortError"));
			return chrome.storage.local.remove("saveMode");
		});
		await click(popup, "#btnBest");
		await waitFor(choiceOpen, 5000, "choice after clearing");
		await click(popup, "#btnChoiceFolder");
		await sleep(400);
		assert.equal(await choiceOpen(), true, "closing the picker leaves the choice open");
		await click(popup, "#btnChoiceCancel");
		log("PASS closed picker keeps the choice open");

		// ---- Ask every time is stored, and a ZIP then asks for a location.
		await click(popup, "#btnAll");
		await waitFor(choiceOpen, 5000, "choice for ask");
		await popup.screenshot({ path: path.join(OUT, "first_download_choice.png") });
		await click(popup, "#btnChoiceAsk");
		await waitFor(async () => (await saveMode()) === "ask", 5000, "ask choice stored");
		log("PASS ask every time is stored");
		await waitFor(() => popup.evaluate(() => !!state.jobId), 5000, "ZIP job after choosing ask");
		const askJob = await popup.evaluate(() => state.jobId);
		await waitFor(
			async () => {
				const st = await sendMessage(popup, { type: "OS_STATUS", jobId: askJob });
				return st?.saveMode === "ask" && st.phase === "saving";
			},
			60000,
			"ZIP to reach the save step in ask mode",
		);
		await click(popup, "#btnCancelJob");
		await waitFor(() => popup.evaluate(() => !state.jobId), 15000, "ask job to end");
		for (const d of await downloads(popup)) known.add(d.id);
		await setPrefs(popup, { saveMode: "default" });
		log("PASS ZIP uses ask mode:", await text(popup, "#progress"));

		// ---- Moving to another artwork without a reload lists the new artwork, not the one the page was loaded with.
		// The file part of an image address, which is the same for every size of one artwork.
		const listedFiles = () =>
			popup.evaluate(() => [
				...new Set([...document.querySelectorAll(".row")].map((row) => new URL(row.dataset.url).pathname.split("/v1/")[0])),
			]);
		const shownFile = () =>
			tab.evaluate(() => {
				let best = null;
				let area = 0;
				for (const img of document.querySelectorAll("img")) {
					const box = img.getBoundingClientRect();
					if (img.closest("a") || box.width * box.height <= area) continue;
					area = box.width * box.height;
					best = img;
				}
				return best ? new URL(best.currentSrc || best.src).pathname.split("/v1/")[0] : null;
			});
		await tab.goto(PAGE, { waitUntil: "networkidle2", timeout: 90000 });
		await waitFor(
			async () => /Forest Hobbit Home/.test(await text(popup, "#pageMeta")) && (await rowCount(popup)) > 0,
			60000,
			"scan of the first artwork",
		);
		await waitFor(() => popup.evaluate(() => !state.busy), 30000, "first scan to finish");
		const firstFiles = await listedFiles();
		assert.deepEqual(firstFiles, [await shownFile()], "the loaded artwork is the only one listed");
		const nextArtwork = await tab.evaluate(() => {
			const here = location.pathname;
			const link = [...document.querySelectorAll('a[href*="/art/"]')].find(
				(a) => a.querySelector("img") && a.getBoundingClientRect().width > 40 && new URL(a.href).pathname !== here,
			);
			link.scrollIntoView({ block: "center" });
			return link.href;
		});
		let reloaded = false;
		const noteReload = () => {
			reloaded = true;
		};
		tab.once("load", noteReload);
		await sleep(500);
		const nextLink = await tab.evaluateHandle(
			(href) => [...document.querySelectorAll('a[href*="/art/"]')].find((a) => a.href === href),
			nextArtwork,
		);
		await nextLink.asElement().click();
		await waitFor(() => tab.evaluate((href) => location.href === href, nextArtwork), 30000, "the page to move to the next artwork");
		await waitFor(
			async () => {
				const files = await listedFiles();
				return files.length > 0 && !files.includes(firstFiles[0]) && !(await popup.evaluate(() => state.busy));
			},
			60000,
			"scan of the next artwork",
		);
		tab.off("load", noteReload);
		assert.equal(reloaded, false, "the page moved without a reload");
		assert.deepEqual(await listedFiles(), [await shownFile()], "the artwork now on the page is the only one listed");
		const movedRoles = await popup.evaluate(() => [...document.querySelectorAll(".row")].map((row) => row.dataset.role));
		assert.ok(movedRoles.includes("max"), "the best quality image is offered after moving");
		assert.equal(await popup.evaluate(() => state.data.page.dataSource), "fetched", "the page's own data is read again after moving");
		// A reload of the same artwork must not find anything that moving to it missed.
		const listedPaths = () => popup.evaluate(() => [...document.querySelectorAll(".row")].map((row) => new URL(row.dataset.url).pathname));
		const movedPaths = await listedPaths();
		await tab.reload({ waitUntil: "networkidle2", timeout: 90000 });
		await waitFor(
			() => popup.evaluate(() => !state.busy && state.data?.page?.dataSource === "document" && document.querySelectorAll(".row").length > 0),
			60000,
			"scan of the reloaded artwork",
		);
		const missedByMoving = (await listedPaths()).filter((imagePath) => !movedPaths.includes(imagePath));
		assert.deepEqual(missedByMoving, [], "moving lists every image a reload lists");
		log(`PASS moving between artworks without a reload: ${movedRoles.length} rows for ${nextArtwork.split("/").pop()}`);

		// ---- A page that still holds the previous version's script, as after an update, can be scanned again.
		await popup.evaluate(async () => {
			await chrome.scripting.executeScript({
				target: { tabId: state.tabId },
				func: () => {
					window.__DA_IMAGE_HUNTER__.stop();
					// What the previous version left on the page.
					window.__DA_IMAGE_HUNTER__ = true;
				},
			});
		});
		const unanswered = await popup.evaluate(() =>
			chrome.tabs.sendMessage(state.tabId, { type: "DA_PING" }).then(
				() => false,
				() => true,
			),
		);
		assert.equal(unanswered, true, "the retired script no longer answers");
		await click(popup, "#btnRescan");
		await waitFor(
			async () => (await rowCount(popup)) > 0 && !(await popup.evaluate(() => state.busy)),
			60000,
			"rescan after the script was replaced",
		);
		assert.deepEqual(await listedFiles(), [await shownFile()], "the rescan lists the artwork on the page");
		log("PASS a leftover script from the previous version is replaced");

		// ---- Paid artwork is served from another folder on the image host, and is still the one listed.
		await tab.goto(PAGE_PAID, { waitUntil: "networkidle2", timeout: 90000 });
		await waitFor(
			async () => /velvetmagicmist/i.test(await text(popup, "#pageMeta")) && (await rowCount(popup)) > 0,
			60000,
			"scan of the paid artwork",
		);
		await waitFor(() => popup.evaluate(() => !state.busy), 30000, "paid artwork scan to finish");
		const paidFiles = await listedFiles();
		assert.deepEqual(paidFiles, [await shownFile()], "the paid artwork is the only one listed");
		assert.match(paidFiles[0], /^\/u\//, "its preview comes from the /u/ folder");
		log("PASS paid artwork preview found");

		// ---- A page's original download is found, along with an upgraded image.
		await tab.goto(PAGE_WITH_ORIGINAL, { waitUntil: "networkidle2", timeout: 90000 });
		await waitFor(async () => /nachr/i.test(await text(popup, "#pageMeta")) && (await rowCount(popup)) > 0, 60000, "scan of the second artwork");
		await waitFor(() => popup.evaluate(() => !state.busy), 30000, "second scan to finish");
		const variants = await popup.evaluate(() => ({
			original: !!document.querySelector('.row[data-role="download"]'),
			q100: [...document.querySelectorAll(".chip")].some((chip) => chip.textContent === "q100"),
		}));
		assert.equal(variants.original, true, "the page's original download is listed");
		assert.equal(variants.q100, true, "a q100 image is listed");
		log("PASS original download and q100 image found");

		// ---- A profile page lists many artworks, and Best only reduces them to one image each.
		await tab.goto("https://www.deviantart.com/dutteart", { waitUntil: "networkidle2", timeout: 90000 });
		await waitFor(() => popup.evaluate(() => !document.querySelector("#rangeBox").classList.contains("hidden")), 30000, "range box");
		await waitForRows(popup);
		await waitFor(() => popup.evaluate(() => !state.busy), 60000, "profile scan to finish");
		const allRows = await rowCount(popup);
		const scrolling = await scrollState();
		assert.equal(scrolling.outer, false, "a long list still has no outer scrollbar");
		assert.equal(scrolling.inner, true, "a long list scrolls inside the panel");
		await setPrefs(popup, { bestOnly: true });
		await sleep(400);
		const bestRows = await rowCount(popup);
		assert.ok(bestRows > 0 && bestRows < allRows, `Best only reduces rows (${allRows} -> ${bestRows})`);
		assert.match(await text(popup, "#summary"), /best only/, "panel says Best only is on");
		await setPrefs(popup, { bestOnly: false });
		await sleep(400);
		assert.ok((await rowCount(popup)) > bestRows, "turning off Best only restores rows");
		log(`PASS profile page: Best only ${allRows} -> ${bestRows} rows`);

		// ---- A profile date range makes one ZIP, and with history on a second run has nothing left to fetch.
		await setPrefs(popup, { rememberSaved: true });
		const rangeFrom = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
		const rangeTo = new Date().toISOString().slice(0, 10);
		await popup.evaluate(
			(from, to) => {
				document.querySelector("#rangeFrom").value = from;
				document.querySelector("#rangeTo").value = to;
				document.querySelector("#btnRangeScan").click();
			},
			rangeFrom,
			rangeTo,
		);
		const rangeStatus = await waitFor(
			async () => {
				const value = await text(popup, "#rangeStatus");
				return /image\(s\) between|failed/.test(value) ? value : null;
			},
			240000,
			"range scan",
			1000,
		);
		log("range:", rangeStatus);
		assert.match(rangeStatus, /^[1-9]\d* image\(s\)/, "range scan found images");
		const rangeView = await popup.evaluate(() => ({
			rangeMode: !!state.data.rangeMode,
			total: state.data.assets.length,
			firstHead: document.querySelector(".asset-head")?.textContent || "",
			summary: document.querySelector("#summary").textContent,
		}));
		assert.equal(rangeView.rangeMode, true, "range results replace the list");
		assert.match(rangeView.firstHead, /^20\d\d-\d\d-\d\d · /, "range rows show their date and title");
		assert.match(rangeView.summary, /published in range/, "the summary describes the range");
		// Thumbnails load lazily, which Chrome may hold back in a background tab, so ask for the first one directly.
		const lazyThumb = await popup.evaluate(() => {
			const thumb = document.querySelector(".thumb");
			const before = { complete: thumb.complete, width: thumb.naturalWidth, loading: thumb.loading, hidden: document.hidden };
			thumb.loading = "eager";
			return before;
		});
		log("first range thumbnail before loading:", JSON.stringify(lazyThumb));
		await waitFor(() => popup.evaluate(() => document.querySelector(".thumb").naturalWidth > 0), 30000, "range thumbnail");
		if (rangeView.total > 40) {
			const assetHeads = () => popup.evaluate(() => document.querySelectorAll(".asset-head").length);
			const firstPage = await assetHeads();
			await popup.evaluate(() => {
				const list = document.querySelector("#list");
				list.scrollTop = list.scrollHeight;
				// A background tab does not fire scroll events by itself.
				list.dispatchEvent(new Event("scroll"));
			});
			await waitFor(async () => (await assetHeads()) > firstPage, 10000, "more results while scrolling");
			log(`PASS long lists load more while scrolling: ${firstPage} -> ${await assetHeads()} of ${rangeView.total}`);
		}
		// Three images are enough to prove the path, and keep the load on the image host low.
		const rangeCount = await popup.evaluate(() => {
			state.range.items = state.range.items.slice(0, 3);
			updateRangeButton();
			return state.range.items.length;
		});
		assert.equal(await text(popup, "#btnRangeDownload"), `Download (${rangeCount})`, "range button counts the images");
		await click(popup, "#btnRangeDownload");
		const rangeZip = await nextDownload(popup, known, "range ZIP");
		assert.equal(path.basename(rangeZip.filename), `dutteart_${rangeFrom}_${rangeTo}.zip`, "range ZIP is named after the dates");
		const rangeFiles = parseZip(fs.readFileSync(rangeZip.filename));
		assert.equal(rangeFiles.length, rangeCount + 1, "range ZIP has every image and the manifest");
		for (const row of parseCsv(rangeFiles.find((f) => f.name === "manifest.csv").data)) {
			assert.match(row.date, /^\d{4}-\d{2}-\d{2}$/, "manifest records the published date");
			assert.match(row.file, /^dutteart_\d{4}-\d{2}-\d{2}_.+\.\w+$/i, "range files keep their automatic names");
			assert.match(row.source_page, /deviantart\.com\/.+\/art\//, "manifest links to the deviation");
		}
		await waitFor(async () => (await text(popup, "#btnRangeDownload")) === "Download (0)", 15000, "saved range images to be excluded");
		assert.equal(await popup.evaluate(() => document.querySelector("#btnRangeDownload").disabled), true, "nothing left to download");
		assert.equal(await historyCount(), rangeCount, "range images are remembered");
		await setPrefs(popup, { rememberSaved: false });
		log("PASS profile range:", path.basename(rangeZip.filename));

		// ---- The offscreen document closes once idle.
		const offscreenOpen = () =>
			popup.evaluate(() => chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] }).then((c) => c.length > 0));
		assert.equal(await offscreenOpen(), true, "offscreen document open after a job");
		await waitFor(async () => !(await offscreenOpen()), 75000, "offscreen document to close", 2000);
		log("PASS offscreen document closes when idle");

		log("ALL CHECKS PASSED");
	} finally {
		await browser.close();
	}
})().catch((e) => {
	console.error("E2E FAILED:", e);
	process.exit(1);
});
