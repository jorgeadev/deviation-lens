const assert = require("node:assert/strict");
const { test } = require("node:test");

require("../../../apps/extension/lib/download-errors.js");
const { describeInterrupt, describeHttp, describeFolderError, describeStartError } = globalThis.DeviationLens.downloadErrors;

test("refused and missing files point to Rescan", () => {
	for (const reason of ["SERVER_FORBIDDEN", "SERVER_UNAUTHORIZED", "SERVER_BAD_CONTENT", "SERVER_FAILED"]) {
		const r = describeInterrupt(reason);
		assert.equal(r.kind, "link", reason);
		assert.match(r.message, /Rescan/, reason);
	}
	for (const status of [401, 403, 404, 410]) assert.equal(describeHttp(status).kind, "link", String(status));
});

test("a cancelled Save As dialog is not a failure", () => {
	assert.equal(describeInterrupt("USER_CANCELED").kind, "cancelled");
	assert.equal(describeStartError("Download canceled by the user").kind, "cancelled");
});

test("network, disk and other reasons get their own kind", () => {
	assert.equal(describeInterrupt("NETWORK_FAILED").kind, "network");
	assert.equal(describeInterrupt("FILE_NO_SPACE").kind, "disk");
	assert.equal(describeInterrupt("FILE_NAME_TOO_LONG").kind, "disk");
	assert.equal(describeInterrupt("CRASH").kind, "other");
	assert.equal(describeInterrupt("").kind, "other");
	assert.equal(describeHttp(429).kind, "network");
	assert.equal(describeHttp(500).kind, "other");
	assert.equal(describeStartError("Invalid filename").kind, "disk");
});

test("folder errors ask for the save location again", () => {
	assert.equal(describeFolderError({ name: "NotFoundError" }).kind, "folder");
	assert.equal(describeFolderError({ name: "NotAllowedError" }).kind, "folder");
	assert.equal(describeFolderError({ name: "QuotaExceededError" }).kind, "disk");
	assert.equal(describeFolderError(new Error("boom")).message, "boom");
});
