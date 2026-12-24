// Agent teams from the whole pool.
//
//   npm run team -- sync [--extra 4000]     check every agent live and rebuild the pool
//   npm run team -- index                   rebuild the search index from the last check
//   npm run team -- pick "<job>"            show which agents would do a job
//   npm run team -- run "<goal>" [--max-cost 1]
//   npm run team -- mcp                     serve the pool to Claude Code, Cursor or Codex
//
// `npm run team:install` makes the same commands work from any folder, as
// `arbor-team run "<goal>"`, without needing this repository to stay in place.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { inspectAll, type PoolAgent } from "../lib/team/pool";
import { createRouter, type RouteDecision, type Router } from "../lib/team/router";
import { runTeam, type TeamRun } from "../lib/team/run";
import { serveTeamMcp } from "../lib/team/mcp-server";
import { TrackRecord } from "../lib/team/track-record";
import type { PoolIndex } from "../lib/team/search";
import { arborListings, publicRegistryListings, sampleListings } from "../lib/team/sources";
import { buildIndex, loadCheck, loadIndex, saveCheck, saveIndex } from "../lib/team/store";

const ROOT = resolve(__dirname, "..");
const POOL_DIRECTORY = process.env.ARBOR_POOL_DIR ?? join(homedir(), ".arbor", "pool");
const LIVE_CHECKS_AT_ONCE = 100;
const STALE_AFTER_DAYS = 7;

function countBy(agents: PoolAgent[]): string {
  const counts = new Map<string, number>();
  for (const agent of agents) counts.set(agent.status, (counts.get(agent.status) ?? 0) + 1);
  return [...counts].map(([status, count]) => `${count} ${status}`).join(", ");
}

async function sync(extra: number): Promise<void> {
  const own = await arborListings();
  const ownUrls = new Set(own.map((listing) => listing.url));
  const wider = extra > 0 ? (await publicRegistryListings()).filter((listing) => !ownUrls.has(listing.url)) : [];
  const listings = [...own, ...sampleListings(wider, extra)];
  console.log(`Checking ${listings.length} agents (${own.length} from Arbor, ${listings.length - own.length} of ${wider.length} more from the public registry)`);
  const agents = await inspectAll(listings, LIVE_CHECKS_AT_ONCE, (done) => {
    if (done % 500 === 0) console.log(`  ${done} checked`);
  });
  console.log(`Arbor's own: ${countBy(agents.slice(0, own.length))}`);
  if (extra > 0) console.log(`From the registry: ${countBy(agents.slice(own.length))}`);

  refuseWorsePool(agents);
  saveCheck(POOL_DIRECTORY, agents);
  await rebuildIndex(agents);
}

/** When the network drops during a check, everyone looks dead. That must not replace a good pool. */
function refuseWorsePool(agents: PoolAgent[]): void {
  const now = agents.filter((agent) => agent.status === "live").length;
  const before = previousIndex()?.agents.length ?? 0;
  if (now >= before / 2 && now > 0) return;
  throw new Error(`Only ${now} agents answered, and the saved pool has ${before}, so it was kept. Check the network and sync again. To start over with a smaller pool, delete ${POOL_DIRECTORY}/pool.json first.`);
}

/** Vectors from the last index are reused, but a lost or damaged one must not stop a rebuild. */
function previousIndex(): PoolIndex | undefined {
  try {
    return loadIndex(POOL_DIRECTORY);
  } catch {
    return undefined;
  }
}

async function rebuildIndex(agents: PoolAgent[]): Promise<void> {
  const previous = previousIndex();
  const index = await buildIndex(agents, previous, (done, total) => {
    if (done % 1_920 === 0 || done === total) console.log(`  ${done} of ${total} new tools indexed`);
  });
  saveIndex(POOL_DIRECTORY, index);
  console.log(`Ready: ${index.agents.length} agents with ${index.refs.length} look-up tools, searchable by ${index.embedder}`);
}

function openRouter(): Router {
  const index = loadIndex(POOL_DIRECTORY);
  const daysOld = Math.floor((Date.now() - Date.parse(index.builtAt)) / 86_400_000);
  if (daysOld >= STALE_AFTER_DAYS) {
    console.error(`The agent pool was last checked ${daysOld} days ago. Refresh it with \`npm run team -- sync\`.`);
  }
  return createRouter(index, new TrackRecord(join(POOL_DIRECTORY, "record.jsonl")));
}

function printDecision(decision: RouteDecision): void {
  if (decision.picks.length === 0) return console.log(`Nobody fits: ${decision.gap}`);
  decision.picks.forEach((pick, position) => {
    console.log(`${position === 0 ? "Pick  " : "Backup"}  ${pick.agent.name}  ${pick.agent.url}\n        ${pick.why}`);
  });
}

function printRun(run: TeamRun, savedTo: string): void {
  console.log(`\n${run.answer}\n`);
  for (const member of run.members) {
    const good = member.receipts.filter((receipt) => receipt.ok).length;
    const who = member.agent ? `${member.agent.name}, ${good} successful tool calls` : member.status;
    console.log(`[${member.status}] ${member.role.id}: ${who} (${Math.round(member.ms / 1000)}s)`);
  }
  console.log(`${Math.round(run.ms / 1000)}s, $${run.costUsd.toFixed(4)}. Full record: ${savedTo}`);
}

async function main(): Promise<void> {
  for (const file of [join(ROOT, ".env.local"), process.env.ARBOR_ENV_FILE]) {
    if (file && existsSync(file)) process.loadEnvFile(file);
  }
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { extra: { type: "string", default: "4000" }, "max-cost": { type: "string", default: "1" } },
  });
  const [command, text] = positionals;
  if (command === "sync") return sync(Number(values.extra));
  if (command === "index") return rebuildIndex(loadCheck(POOL_DIRECTORY));
  if (command === "mcp") return serveTeamMcp(openRouter);
  if ((command !== "pick" && command !== "run") || !text) {
    throw new Error('Use: sync | index | pick "<job>" | run "<goal>" | mcp');
  }
  const router = openRouter();
  if (command === "pick") return printDecision(await router.route(text));
  const run = await runTeam(text, router, {
    maxCostUsd: Number(values["max-cost"]),
    onEvent: (message) => console.log(`  ${message}`),
  });
  const runs = join(POOL_DIRECTORY, "runs");
  mkdirSync(runs, { recursive: true });
  const savedTo = join(runs, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(savedTo, JSON.stringify(run, null, 2));
  printRun(run, savedTo);
}

main().then(
  // The server lives until its client leaves; anything else is finished here.
  () => process.argv[2] !== "mcp" && process.exit(0),
  (error: Error) => {
    console.error(error.message);
    process.exit(1);
  },
);
