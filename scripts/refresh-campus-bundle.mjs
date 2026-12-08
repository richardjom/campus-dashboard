#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const paths = process.argv.slice(2);
assert(paths.length > 0, "Supply the 2026 campus metric CSV paths to refresh.");
const bundlePath = resolve("src/data/preloaded-campus-bundle.json");
const refreshPath = resolve("src/data/campus-bundle-refresh.json");
const previous = JSON.parse(readFileSync(bundlePath, "utf8"));
const temporary = mkdtempSync(join(tmpdir(), "campus-refresh-"));
try {
  const modulePath = join(temporary, "metrics.mjs");
  await build({ entryPoints: [resolve("src/lib/sunday-metrics.ts")], outfile: modulePath, bundle: true, platform: "node", format: "esm" });
  const { parseCampusDashboardBundleFromParts, mergeSundayMetrics } = await import(pathToFileURL(modulePath));
  const parts = paths.map((path) => ({ name: basename(path), text: readFileSync(path, "utf8") }));
  const parsed = parseCampusDashboardBundleFromParts(parts);
  const incoming = parsed.filter((row) => row.campus !== "Online");
  const fields = [...new Set(incoming.flatMap((r) => r.available_metrics))];
  const key = (r) => [r.service_date, r.campus, r.service_time ?? ""].join("|");
  const oldByKey = new Map(previous.map((r) => [key(r), r]));
  assert.equal(oldByKey.size, previous.length, "Existing bundle has duplicate keys.");
  const campuses = new Set(previous.map((r) => r.campus));
  const corrections = [];
  for (const row of incoming) {
    assert(campuses.has(row.campus), `Unknown campus: ${row.campus}`);
    assert(row.service_date.startsWith("2026-"), `Unexpected year: ${row.service_date}`);
    assert(row.service_date <= new Date().toISOString().slice(0, 10), `Future actual: ${row.service_date}`);
    const old = oldByKey.get(key(row));
    for (const field of row.available_metrics) {
      assert(Number.isSafeInteger(row[field]) && row[field] >= 0, `Invalid ${field} at ${key(row)}`);
      if (old && old[field] !== row[field]) corrections.push({ key: key(row), field, previous: old[field], value: row[field] });
    }
  }
  const combined = mergeSundayMetrics(previous, incoming);
  const nextByKey = new Map(combined.map((r) => [key(r), r]));
  assert.equal(combined.length, nextByKey.size);
  for (const row of incoming) {
    for (const field of row.available_metrics) assert.equal(nextByKey.get(key(row))[field], row[field]);
  }
  for (const old of previous) {
    const next = nextByKey.get(key(old));
    if (!old.service_date.startsWith("2026-")) assert.deepEqual(next, old, "Historical data changed.");
    assert.equal(next.volunteers, old.volunteers, "Volunteer data changed.");
  }
  writeFileSync(bundlePath, JSON.stringify(combined, null, 2) + "\n");
  const priorRefresh = JSON.parse(readFileSync(refreshPath, "utf8"));
  if (corrections.length) writeFileSync(refreshPath, JSON.stringify({
    revisions: [...priorRefresh.revisions, { id: new Date().toISOString(), corrections }],
  }, null, 2) + "\n");
  console.log(JSON.stringify({ recordsImported: incoming.length, onlineRecordsExcluded: parsed.length - incoming.length, recordsAdded: combined.length - previous.length,
    correctedValues: corrections.length, totalRecords: combined.length,
    metrics: fields.map((field) => {
      const rows = incoming.filter((r) => r.available_metrics.includes(field));
      return { field, count: rows.length, first: rows[0].service_date, latest: rows.at(-1).service_date,
        total: rows.reduce((sum, r) => sum + r[field], 0) };
    }),
  }, null, 2));
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
