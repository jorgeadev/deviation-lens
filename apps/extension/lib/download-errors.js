// Turns download failures into messages a user can act on. Each result has a kind, which the panel uses to offer a fix:
// "link" (rescan the page), "folder" (choose the save location again), "cancelled", "network", "disk" or "other".
(() => {
	const RESCAN = "Press Rescan to get fresh links, then download again.";

	function result(kind, message) {
		return { kind, message };
	}

	// Reasons from chrome.downloads.InterruptReason.
	function describeInterrupt(reason) {
		const r = String(reason || "");
		if (r === "USER_CANCELED") return result("cancelled", "Saving was cancelled.");
		if (r === "SERVER_FORBIDDEN" || r === "SERVER_UNAUTHORIZED")
			return result("link", `DeviantArt refused the file, probably because its link expired. ${RESCAN}`);
		if (r === "SERVER_BAD_CONTENT") return result("link", `The file is no longer at that address. ${RESCAN}`);
		if (r.startsWith("SERVER_")) return result("link", `The image server returned an error (${r}). ${RESCAN}`);
		if (r.startsWith("NETWORK_")) return result("network", "The connection dropped while downloading. Check your connection and try again.");
		if (r === "FILE_NO_SPACE") return result("disk", "There is not enough free space on the disk.");
		if (r === "FILE_ACCESS_DENIED")
			return result("disk", "Chrome is not allowed to write to the Downloads folder. Check the folder in Chrome's download settings.");
		if (r === "FILE_NAME_TOO_LONG")
			return result("disk", "The file name or folder path is too long. Shorten the file name template in Settings.");
		if (r === "FILE_BLOCKED" || r === "FILE_SECURITY_CHECK_FAILED" || r === "FILE_VIRUS_INFECTED")
			return result("disk", "Chrome or your antivirus blocked the file. See chrome://downloads for details.");
		if (r === "USER_SHUTDOWN" || r === "CRASH") return result("other", "The download stopped because Chrome closed.");
		if (r.startsWith("FILE_")) return result("disk", `Chrome could not save the file (${r}).`);
		return result("other", r ? `The download was interrupted (${r}).` : "The download was interrupted.");
	}

	function describeHttp(status) {
		if (status === 401 || status === 403)
			return result("link", `DeviantArt refused the file (HTTP ${status}), probably because its link expired. ${RESCAN}`);
		if (status === 404 || status === 410) return result("link", `The file is no longer at that address (HTTP ${status}). ${RESCAN}`);
		if (status === 429) return result("network", "DeviantArt is limiting requests (HTTP 429). Wait a minute and try again.");
		return result("other", `The image server returned HTTP ${status}.`);
	}

	// Errors thrown by the File System Access API while writing to the chosen folder.
	function describeFolderError(e) {
		const name = e?.name || "";
		if (name === "NotFoundError") return result("folder", "The download folder was moved or deleted. Choose the save location again.");
		if (name === "NotAllowedError" || name === "SecurityError")
			return result("folder", "Access to the download folder was lost. Choose the save location again.");
		if (name === "QuotaExceededError") return result("disk", "There is not enough free space on the disk.");
		if (name === "NoModificationAllowedError" || name === "InvalidStateError")
			return result("folder", "The download folder cannot be written to. Choose the save location again.");
		return result("other", String(e?.message || e || "Could not save the file."));
	}

	// Download calls can fail before they start, with a message rather than an interrupt reason.
	function describeStartError(message) {
		const text = String(message || "");
		if (/cancel/i.test(text)) return result("cancelled", "Saving was cancelled.");
		if (/invalid filename/i.test(text)) return result("disk", "Chrome rejected the file name. Check the file name template in Settings.");
		if (/invalid url/i.test(text)) return result("link", `The image link is not valid. ${RESCAN}`);
		return result("other", text || "Chrome did not start the download.");
	}

	globalThis.DeviationLens = globalThis.DeviationLens || {};
	globalThis.DeviationLens.downloadErrors = { describeInterrupt, describeHttp, describeFolderError, describeStartError };
})();
