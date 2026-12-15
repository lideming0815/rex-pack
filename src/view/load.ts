// Gathers the panel's model: local state on every refresh, reviews and shared material on a slower one.
import { existsSync } from "node:fs";
import type { Store } from "../store.ts";
import { type Checkout, readCheckout } from "./checkout.ts";
import { forgeOf, lookupReview, type ReviewLookup } from "./ci.ts";
import { madeTrees, ownedBy } from "./mine.ts";
import { type Group, type Material, type Row, rowState, sortGroups } from "./model.ts";
import { type JobReader, type Scope, scanMaterials } from "./sources.ts";

export interface LoadDeps {
  store: Pick<Store, "list"> & Partial<Pick<Store, "operations">>;
  reader: JobReader;
  env: NodeJS.ProcessEnv;
  /** The session and its open blocks, asked of Rex again on each slow refresh. */
  scope: () => Promise<Scope>;
  /** Folder globs below each main repository where shared material is kept. */
  materials: string[];
}

const LOOKUPS_AT_ONCE = 4;
const reviewKey = (checkout: Checkout): string => `${checkout.root}\n${checkout.branch}`;

export class Loader {
  private readonly deps: LoadDeps;
  private scope: Scope | null = null;
  private readonly reviews = new Map<string, ReviewLookup>();
  private readonly materials = new Map<string, Material[]>();
  private groups: Group[] = [];
  /** When reviews were last looked up. */
  checkedAt: number | null = null;
  /** Show the whole Rex session even when the agent session is known. */
  all = false;

  constructor(deps: LoadDeps) {
    this.deps = deps;
  }

  /** Which work is listed, for the title; null when nobody asked for one agent session. */
  get showing(): { mine: boolean; text: string } | null {
    const { mine, unknown } = this.scope ?? {};
    if (mine) return { mine: !this.all, text: this.all ? "整个窗口" : "当前会话" };
    return unknown ? { mine: false, text: `整个窗口（${unknown}）` } : null;
  }

  private review(checkout: Checkout): Group["review"] {
    if (!checkout.branch || !forgeOf(checkout.origin)) return "none";
    return this.reviews.get(reviewKey(checkout)) ?? "pending";
  }

  /** The session's jobs as they are on disk now, grouped by checkout. Reviews and material are the last ones seen. */
  async local(signal?: AbortSignal): Promise<Group[]> {
    this.scope ??= await this.deps.scope();
    const scope = this.scope;
    const { store } = this.deps;
    const [every, log] = [store.list(), store.operations?.() ?? []];
    const mine = scope.mine ? ownedBy(scope.mine, every, log) : null;
    const narrow = mine !== null && !this.all;
    const listed = every.filter((job) => (narrow ? mine.jobs.has(job.id) : this.deps.reader.inSession(job, scope)));
    const here = madeTrees(log, (row) => row.actor_pane !== null && scope.blocks.has(row.actor_pane));
    const trees = [...(mine?.trees ?? []), ...(narrow ? [] : here)].filter((path) => existsSync(path));
    const jobs = listed.map((job) => this.deps.reader.observed(job));
    const workdirs = [...new Set([...jobs.map((job) => job.workdir), ...trees])];
    const checkouts = await Promise.all(workdirs.map((workdir) => readCheckout(workdir, this.deps.env, signal)));
    const byWorkdir = new Map(workdirs.map((workdir, index) => [workdir, checkouts[index] as Checkout]));
    const groups = new Map<string, Group>();
    const groupOf = (workdir: string): Group => {
      const checkout = byWorkdir.get(workdir) as Checkout;
      const materials = this.materials.get(checkout.main) ?? [];
      const group = groups.get(checkout.root) ?? { checkout, rows: [], review: this.review(checkout), materials };
      groups.set(checkout.root, group);
      return group;
    };
    for (const job of jobs) {
      const row: Row = { job, state: rowState(job), facts: this.deps.reader.facts(job) };
      groupOf(job.workdir).rows.push(row);
    }
    for (const path of trees) groupOf(path);
    this.groups = sortGroups([...groups.values()]);
    return this.groups;
  }

  /** Ask Rex, the forges and the material folders again. Each answer replaces the one kept from last time. */
  async remote(signal?: AbortSignal): Promise<void> {
    this.scope = await this.deps.scope();
    const groups = await this.local(signal);
    const queue = groups.filter((group) => group.review !== "none");
    const worker = async () => {
      for (let group = queue.shift(); group !== undefined; group = queue.shift()) {
        const { checkout } = group;
        const forge = forgeOf(checkout.origin);
        if (!forge || !checkout.branch) continue;
        const found = await lookupReview(forge, checkout.root, checkout.branch, this.deps.env, signal);
        this.reviews.set(reviewKey(checkout), found);
      }
    };
    await Promise.all(Array.from({ length: Math.min(LOOKUPS_AT_ONCE, queue.length) }, worker));
    const jobIds = groups.flatMap((group) => group.rows.map((row) => row.job.id));
    const log = this.deps.store.operations?.() ?? [];
    const briefs = new Map(log.flatMap((row) => (row.detail.brief ? [[row.job_id, row.detail.brief]] : [])));
    for (const main of new Set(groups.map((group) => group.checkout.main))) {
      this.materials.set(main, scanMaterials(main, this.deps.materials, jobIds, briefs));
    }
    this.checkedAt = Date.now();
  }
}
