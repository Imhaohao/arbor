// Does the router pick agents that really do the job? Every answerable job is
// carried out by the picked agent for real and graded against a known fact.
//
//   npx tsx eval/team-router/run.ts [--set jobs-2.json] [--only id,id]

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createRouter } from "../../lib/team/router";
import { runTeam, type TeamRun } from "../../lib/team/run";
import { loadIndex } from "../../lib/team/store";

interface Job {
  id: string;
  job: string;
  expect?: string[];
  reference?: string;
}

const POOL = process.env.ARBOR_POOL_DIR ?? join(homedir(), ".arbor", "pool");
const AT_ONCE = 4;

async function getJson(url: string): Promise<unknown> {
  return (await fetch(url, { signal: AbortSignal.timeout(15_000) })).json();
}

interface Reference {
  fetch: () => Promise<number>;
  tolerance: (value: number) => number;
}

const rate = (from: string, to: string): Reference => ({
  fetch: async () =>
    ((await getJson(`https://api.frankfurter.dev/v1/latest?base=${from}&symbols=${to}`)) as { rates: Record<string, number> })
      .rates[to],
  tolerance: (value) => value * 0.02,
});

const coin = (pair: string): Reference => ({
  fetch: async () =>
    Number(((await getJson(`https://api.coinbase.com/v2/prices/${pair}/spot`)) as { data: { amount: string } }).data.amount),
  tolerance: (value) => value * 0.03,
});

const temperature = (latitude: number, longitude: number): Reference => ({
  fetch: async () =>
    (
      (await getJson(
        `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&current=temperature_2m`,
      )) as { current: { temperature_2m: number } }
    ).current.temperature_2m,
  tolerance: () => 3,
});

const REFERENCES: Record<string, Reference> = {
  "usd-eur": rate("USD", "EUR"),
  "gbp-jpy": rate("GBP", "JPY"),
  "btc-usd": coin("BTC-USD"),
  "eth-usd": coin("ETH-USD"),
  "usd-inr": rate("USD", "INR"),
  "sol-usd": coin("SOL-USD"),
  "eur-chf": rate("EUR", "CHF"),
  "ltc-usd": coin("LTC-USD"),
  "temp-lima": temperature(-12.05, -77.04),
  "temp-reykjavik": temperature(64.15, -21.94),
  "temp-tokyo": temperature(35.68, 139.69),
  "temp-nairobi": temperature(-1.29, 36.82),
};

async function isCorrect(job: Job, output: string): Promise<{ ok: boolean; wanted: string }> {
  if (job.reference) {
    const { fetch: read, tolerance } = REFERENCES[job.reference];
    const truth = await read();
    const numbers = (output.replace(/,(?=\d{3})/g, "").match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
    return { ok: numbers.some((n) => Math.abs(n - truth) <= tolerance(truth)), wanted: String(truth) };
  }
  const missing = (job.expect ?? []).filter((pattern) => !new RegExp(pattern, "i").test(output));
  return { ok: missing.length === 0, wanted: missing.join(" & ") };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { only: { type: "string" }, set: { type: "string", default: "jobs.json" } } });
  if (process.env.ARBOR_ENV_FILE) process.loadEnvFile(process.env.ARBOR_ENV_FILE);
  const jobs = JSON.parse(readFileSync(join(__dirname, values.set), "utf8")) as { answerable: Job[]; none: Job[] };
  const wanted = values.only?.split(",");
  const keep = (job: Job) => !wanted || wanted.includes(job.id);
  const router = createRouter(loadIndex(POOL));
  const rows: Array<{ id: string; ok: boolean; note: string; run?: TeamRun }> = [];

  const answer = async (job: Job) => {
    const role = { id: "member", job: job.job, needsAgent: true, dependsOn: [] };
    const run = await runTeam(job.job, router, { roles: [role] });
    const [member] = run.members;
    const { ok, wanted: missing } = member.agent ? await isCorrect(job, member.output) : { ok: false, wanted: "" };
    const note = member.agent
      ? `${member.status === "partial" ? "[says it is incomplete] " : ""}${member.agent.name}${member.setbacks.length ? ` (after ${member.setbacks.length} setback)` : ""}${ok ? "" : `; wanted ${missing}`}`
      : member.output.slice(0, 200);
    rows.push({ id: job.id, ok, note, run });
    console.log(`${ok ? "pass" : "FAIL"}  ${job.id}: ${note}`);
  };
  const refuse = async (job: Job) => {
    const { picks } = await router.route(job.job);
    const ok = picks.length === 0;
    const note = ok ? "refused" : `picked ${picks[0].agent.name}`;
    rows.push({ id: job.id, ok, note });
    console.log(`${ok ? "pass" : "FAIL"}  ${job.id}: ${note}`);
  };

  const queue = [
    ...jobs.answerable.filter(keep).map((job) => () => answer(job)),
    ...jobs.none.filter(keep).map((job) => () => refuse(job)),
  ];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      await next().catch((error: Error) => console.log(`FAIL  error: ${error.message}`));
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));

  const real = rows.filter((row) => row.run);
  const cost = real.reduce((sum, row) => sum + row.run!.costUsd, 0);
  const seconds = real.map((row) => row.run!.ms / 1000).sort((a, b) => a - b);
  console.log(`\nDone correctly: ${real.filter((row) => row.ok).length} of ${real.length}`);
  console.log(`Refused correctly: ${rows.filter((row) => !row.run && row.ok).length} of ${rows.length - real.length}`);
  console.log(`Middle time ${Math.round(seconds[Math.floor(seconds.length / 2)] ?? 0)}s, total cost $${cost.toFixed(3)}`);
  mkdirSync(join(POOL, "eval"), { recursive: true });
  writeFileSync(join(POOL, "eval", `${Date.now()}.json`), JSON.stringify(rows, null, 1));
}

void main();
