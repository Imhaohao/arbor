import { validateDag } from "../hive/dag";
import { callOpenAIJSON } from "../openai";
import { askModel } from "./ask-model";

export interface TeamRole {
  id: string;
  job: string;
  /** True when the job needs live facts or a tool, so an outside agent must do it. */
  needsAgent: boolean;
  dependsOn: string[];
}

const MAX_ROLES = 6;

const PLANNER_PROMPT = `You split a goal into the smallest team that can do it well. Each member does one job.

Mark needs_agent true when the job needs current facts, data, search, documents, or a calculation tool; an outside agent with real tools will be found for it.
Mark needs_agent false only for thinking work done from the other members' results, such as comparing or deciding. A lead always writes the final answer afterwards, so never add a member for writing or summarising.
Write each job so it stands alone: include every name, place, date, unit and limit it needs, and say what it must return. Name the kind of source or data wanted, not a product. Ask only for things that can exist: a daily weather forecast reaches about ten days ahead, so for later dates ask for typical conditions instead.
Each member gets one agent with one kind of source, so split work that needs different kinds of sources, and ask only for what the goal really needs. When the goal compares options, ask for the same facts from the same kinds of sources about each one, worded alike, so that no option looks worse only because less was asked about it. Members run at the same time unless one truly needs another's result.
Use 1 to ${MAX_ROLES} members. One member is right for a simple goal.

Reply with JSON only: {"members":[{"id":"lowercase-name","job":"...","needs_agent":true,"depends_on":[]}]}`;

interface PlannerReply {
  members?: Array<{ id?: string; job?: string; needs_agent?: boolean; depends_on?: string[] }>;
}

export function parsePlan(reply: PlannerReply): TeamRole[] {
  const roles = (reply.members ?? []).map((member) => ({
    id: String(member.id ?? "").trim(),
    job: String(member.job ?? "").trim(),
    needsAgent: member.needs_agent !== false,
    dependsOn: Array.isArray(member.depends_on) ? member.depends_on.map(String) : [],
  }));
  if (roles.length > MAX_ROLES) throw new Error(`the plan has ${roles.length} members; the limit is ${MAX_ROLES}`);
  if (roles.some((role) => !role.id || !role.job)) throw new Error("the plan has a member without a name or a job");
  const checked = validateDag(
    roles.map((role) => ({ id: role.id, description: role.job, depends_on: role.dependsOn })),
  );
  if (!checked.ok) throw new Error(checked.error);
  return roles;
}

export async function planTeam(goal: string, today = new Date()): Promise<TeamRole[]> {
  let problem = "";
  for (let attempt = 1; ; attempt++) {
    const reply = await askModel(() =>
      callOpenAIJSON<PlannerReply>({
        systemPrompt: PLANNER_PROMPT,
        userPrompt: `Today is ${today.toISOString().slice(0, 10)}.\nGoal: ${goal}${problem}`,
        maxTokens: 2_000,
        timeoutMs: 60_000,
        retries: 0,
        purpose: "judge",
      }),
    );
    try {
      return parsePlan(reply);
    } catch (error) {
      if (attempt === 2) throw error;
      problem = `\n\nYour last plan was refused: ${(error as Error).message}. Fix it.`;
    }
  }
}

const REWORD_PROMPT = `A team member's job could not be done as worded with the outside agents available. Word it again as an easier job that still helps the goal: drop side demands, accept another kind of source, or ask for the closest thing that can be found.
Keep every name, place, date and unit it needs. Reply with JSON only: {"job":"<the new job, or an empty string if nothing easier would help>"}`;

export async function rewordJob(goal: string, role: TeamRole, reason: string): Promise<string | undefined> {
  const reply = await askModel(() =>
    callOpenAIJSON<{ job?: string }>({
      systemPrompt: REWORD_PROMPT,
      userPrompt: `Goal: ${goal}\n\nJob: ${role.job}\n\nWhat went wrong: ${reason.slice(0, 2_000)}`,
      maxTokens: 1_000,
      timeoutMs: 45_000,
      retries: 0,
      purpose: "judge",
    }),
  );
  return reply.job?.trim() || undefined;
}
