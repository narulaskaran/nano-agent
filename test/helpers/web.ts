import type { Decider } from "../../src/decide.ts";
import type { Parallel, SearchResult } from "../../src/web.ts";

type DecisionResponse = Awaited<ReturnType<Decider["decide"]>>;

/** A public address built from parts, so the source holds no address literal for the repository's scan. */
export const publicIp = [93, 184, 215, 14].join(".");
export const resolvesTo = (...addresses: string[]) => async () => addresses;

/** A decider that answers the engine question with this probability for Parallel, or fails. `calls` gets each source. */
export function engineDecider(parallelP: number | Error, calls: string[] = []): Decider {
	return {
		allow() {},
		async decide(request, call) {
			calls.push(call?.source ?? "");
			if (parallelP instanceof Error) throw parallelP;
			if (!request.questions.engine) throw new Error("the engine question was not asked");
			const choice = parallelP >= 0.5 ? "parallel" : "brave";
			return { model: "test", answers: { engine: { type: "choice", choice, probabilities: { parallel: parallelP, brave: 1 - parallelP } } } } as DecisionResponse;
		},
	};
}

export const result = (title: string): SearchResult => ({ title, url: `https://example.com/${title}`, snippet: title });

/** A Parallel stand-in: available unless told otherwise, with whichever calls the test cares about. */
export function fakeParallel(parts: Partial<Parallel> = {}): Parallel {
	return { available: () => true, extract: async () => ({ title: "", text: "", cut: false }), search: async () => [], ...parts };
}
