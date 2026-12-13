// Gathers the panel's model: local state on every refresh, reviews and shared material on a slower one.
import type { Store } from "../store.ts";
import { type Checkout, readCheckout } from "./checkout.ts";
import { forgeOf, lookupReview, type ReviewLookup } from "./ci.ts";
import { type Group, type Material, type Row, rowState, sortGroups } from "./model.ts";
import { inSession, type JobReader, type Scope, scanMaterials } from "./sources.ts";

export interface LoadDeps {
  store: Pick<Store, "list">;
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

  constructor(deps: LoadDeps) {
    this.deps = deps;
  }

  private review(checkout: Checkout): Group["review"] {
    if (!checkout.branch || !forgeOf(checkout.origin)) return "none";
    return this.reviews.get(reviewKey(checkout)) ?? "pending";
  }

  /** The session's jobs as they are on disk now, grouped by checkout. Reviews and material are the last ones seen. */
  async local(signal?: AbortSignal): Promise<Group[]> {
    this.scope ??= await this.deps.scope();
    const scope = this.scope;
    const listed = this.deps.store.list().filter((job) => inSession(job, scope));
    const jobs = listed.map((job) => this.deps.reader.observed(job));
    const workdirs = [...new Set(jobs.map((job) => job.workdir))];
    const checkouts = await Promise.all(workdirs.map((workdir) => readCheckout(workdir, this.deps.env, signal)));
    const byWorkdir = new Map(workdirs.map((workdir, index) => [workdir, checkouts[index] as Checkout]));
    const groups = new Map<string, Group>();
    for (const job of jobs) {
      const checkout = byWorkdir.get(job.workdir) as Checkout;
      const row: Row = { job, state: rowState(job), facts: this.deps.reader.facts(job) };
      const group = groups.get(checkout.root) ?? {
        checkout,
        rows: [],
        review: this.review(checkout),
        materials: this.materials.get(checkout.main) ?? [],
      };
      group.rows.push(row);
      groups.set(checkout.root, group);
    }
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
    for (const main of new Set(groups.map((group) => group.checkout.main))) {
      this.materials.set(main, scanMaterials(main, this.deps.materials, jobIds));
    }
    this.checkedAt = Date.now();
  }
}
