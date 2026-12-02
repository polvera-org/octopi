/**
 * Run limits (architecture §3.3 "Hard budget / turns").
 *
 * - `max_turns`: a turn that ends asking for tools when `maxTurns` turns have
 *   already run would start turn `maxTurns + 1`, so the run stops there.
 * - `budget` (only with `hardBudget`): `priorCostMicrousd + runCostMicrousd`
 *   reaches `maxCostMicrousd`, checked at every assistant `cost` frame. One
 *   message may overshoot (it is already paid for); the host proxy meter stays
 *   authoritative. A `maxCostMicrousd` of 0 means no cap.
 */

export type LimitHit = "max_turns" | "budget";

export interface LimitsOptions {
	maxTurns: number;
	maxCostMicrousd: number;
	priorCostMicrousd: number;
	hardBudget: boolean;
}

export class RunLimits {
	private turns = 0;
	private runCost = 0;
	private readonly opts: LimitsOptions;

	constructor(opts: LimitsOptions) {
		this.opts = opts;
	}

	get runCostMicrousd(): number {
		return this.runCost;
	}

	get turnsCompleted(): number {
		return this.turns;
	}

	/** True when the budget is already spent before the run starts (nothing should be sent). */
	exhaustedAtStart(): boolean {
		return this.budgetSpent();
	}

	/** Call at each `turn_end`; `continues` = the assistant asked for tools, so another turn follows. */
	turnEnded(continues: boolean): LimitHit | undefined {
		this.turns++;
		return continues && this.turns >= this.opts.maxTurns ? "max_turns" : undefined;
	}

	/** Call with each `cost` frame's `microusd`. */
	addCost(microusd: number): LimitHit | undefined {
		this.runCost += Math.max(0, microusd);
		return this.budgetSpent() ? "budget" : undefined;
	}

	private budgetSpent(): boolean {
		const { hardBudget, maxCostMicrousd, priorCostMicrousd } = this.opts;
		return hardBudget && maxCostMicrousd > 0 && priorCostMicrousd + this.runCost >= maxCostMicrousd;
	}
}
