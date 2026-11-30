// `pnpm release:check`, run on pull requests and in release.yml's CI run:
// each package's version has its heading, intro and link, every entry
// from `checkedFrom` up opens with a bold lead-in that ends a sentence,
// since the release text and the site show the lead-ins alone, and each
// new migration has its `### Schema` entry.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { ChangelogSection } from "./changelog.ts";
import { REPOSITORY_URL, type ReleasePackage } from "./packages.ts";
import {
	findLink,
	findRelease,
	readChangelog,
	readVersion,
	releaseHeading,
} from "./release.ts";
import { compareVersions, isVersion } from "./version.ts";

export interface CheckInput {
	readonly root: string;
	readonly packages: readonly ReleasePackage[];
}

/** One problem, as `file:line: message`. */
export type Problem = string;

const SENTENCE_END = /[.!?]$/;

/** The problems in every package's changelog; empty when all pass. */
export function checkReleases(input: CheckInput): Problem[] {
	return input.packages.flatMap((pkg) => checkPackage(input.root, pkg));
}

function checkPackage(root: string, pkg: ReleasePackage): Problem[] {
	const problems: Problem[] = [];
	const file = pkg.changelog;
	const version = readVersion(root, pkg);
	const changelog = readChangelog(root, pkg);

	const release = findRelease(changelog, version);
	if (!release) {
		problems.push(
			`${file}: ${pkg.name} is at ${version} in ${pkg.directory}/package.json, ` +
				`but there is no "## ${releaseHeading(version, "YYYY-MM-DD")}" heading.`,
		);
	} else if (release.intro === undefined) {
		// release:notes stops on it, after the release PR has merged.
		problems.push(
			`${file}:${release.line}: ${version} has no intro paragraph under its heading.`,
		);
	}
	const link = findLink(changelog, version);
	if (!link?.url.startsWith(`${REPOSITORY_URL}/`)) {
		problems.push(
			`${file}: no "[${version}]: ${REPOSITORY_URL}/…" link for ${pkg.name} ${version}.`,
		);
	}

	const sections = [
		...(changelog.unreleased ? [changelog.unreleased] : []),
		...changelog.releases.filter(
			(section) =>
				section.version !== undefined &&
				isVersion(section.version) &&
				compareVersions(section.version, pkg.checkedFrom) >= 0,
		),
	];
	for (const section of sections) {
		for (const group of section.groups) {
			for (const entry of group.entries) {
				if (entry.leadIn === undefined) {
					problems.push(
						`${file}:${entry.line}: the entry has no bold lead-in (**…**).`,
					);
				} else if (!SENTENCE_END.test(entry.leadIn)) {
					problems.push(
						`${file}:${entry.line}: the lead-in does not end with a period: **${entry.leadIn}**`,
					);
				}
			}
		}
	}
	problems.push(...checkSchemaEntries(root, pkg, sections));
	return problems;
}

const MIGRATION = /^(\d{4})_.+\.sql$/;

/**
 * Each migration from `migrations.from` up needs a `### Schema` entry whose
 * lead-in names its file, in `[Unreleased]` or a checked release, so the PR
 * that adds the migration says what `drizzle-kit generate` writes for it.
 */
function checkSchemaEntries(
	root: string,
	pkg: ReleasePackage,
	sections: readonly ChangelogSection[],
): Problem[] {
	if (!pkg.migrations) return [];
	const { directory, from } = pkg.migrations;
	const leadIns = sections.flatMap((section) =>
		section.groups
			.filter((group) => /^schema$/i.test(group.heading))
			.flatMap((group) => group.entries.map((entry) => entry.leadIn ?? "")),
	);
	return readdirSync(join(root, directory))
		.filter((file) => Number(MIGRATION.exec(file)?.[1] ?? -1) >= from)
		.sort()
		.filter((file) => !leadIns.some((leadIn) => leadIn.includes(file)))
		.map(
			(file) =>
				`${pkg.changelog}: ${directory}/${file} has no "### Schema" entry whose lead-in names it ` +
				"and says what drizzle-kit generate writes for it.",
		);
}
