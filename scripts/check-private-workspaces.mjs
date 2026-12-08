// Fails CI when any workspace other than the published candidates can be published. Without
// "private": true, a stray `npm publish` at the root would upload the whole repository.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PUBLISHABLE_WORKSPACES = Object.freeze(new Set(["@time-fit/core", "@time-fit/storage-prisma", "@time-fit/integrations"]));

/** @returns {Array<{ location: string, name: string }>} every Yarn workspace, the root included */
function listWorkspaces() {
  const output = execFileSync("yarn", ["workspaces", "list", "--json"], { encoding: "utf8" });
  return output.trim().split("\n").map((line) => JSON.parse(line));
}

/** @returns {string[]} "location (name)" for each workspace that must be private but is not */
function findPublishableWorkspaces(workspaces, readManifest) {
  return workspaces
    .filter(({ name }) => !PUBLISHABLE_WORKSPACES.has(name))
    .filter(({ location }) => readManifest(location).private !== true)
    .map(({ location, name }) => `${location} (${name})`);
}

const readManifest = (location) => JSON.parse(readFileSync(join(location, "package.json"), "utf8"));
const unexpected = findPublishableWorkspaces(listWorkspaces(), readManifest);
if (unexpected.length > 0) {
  console.error(`These workspaces must set "private": true:\n  ${unexpected.join("\n  ")}`);
  process.exit(1);
}
console.log("only published candidates can be published");
