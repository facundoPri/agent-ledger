import { describe, expect, it } from "bun:test";
import { runSimple, type WatchClock } from "./policy.ts";
import { fakeReader, passingCheck, pendingCheck } from "./fakes.test-helper.ts";
import type { Check, PollingOptions, PrContext, ProgressVerdict } from "./types.ts";
import { parsePrNumber } from "./types.ts";

const context: PrContext = {
  owner: "owner",
  repo: "repo",
  number: parsePrNumber(1),
};
const options: PollingOptions = {
  interval: 60,
  sweepInterval: 300,
  timeout: 0,
  maxQueryErrors: 5,
  allowDraft: false,
  coderabbitWait: 720,
  requireCoderabbit: false,
};

function run(
  checksAt: (poll: number) => readonly Check[],
  overrides: Partial<PollingOptions> = {}
) {
  let now = 0;
  let poll = 0;
  const emitted: ProgressVerdict[] = [];
  const base = fakeReader();
  const reader = {
    ...base,
    async checksFastPath() {
      return { kind: "checks" as const, checks: checksAt(poll++) };
    },
  };
  const clock: WatchClock = {
    now: () => now,
    observedAt: () => "t",
    sleep: async (seconds) => {
      now += seconds;
    },
  };
  return runSimple({
    dependencies: { reader, clock, emit: (v) => emitted.push(v) },
    contexts: [context],
    mode: "single",
    statusOnly: false,
    options: { ...options, ...overrides },
  }).then((verdict) => ({ verdict, emitted, polls: poll }));
}

describe("CodeRabbit gate", () => {
  it("reports it did not review the head when the status stays pending past the cap", async () => {
    const { verdict, polls } = await run(() => [
      passingCheck("Node 24 tests"),
      pendingCheck("CodeRabbit"),
    ]);
    expect(verdict.kind).toBe("TIMEOUT");
    expect(verdict).toMatchObject({ reason: { kind: "coderabbit-not-reviewed" } });
    expect(polls).toBe(13);
  });

  it("returns READY once the status passes inside the cap", async () => {
    const { verdict, emitted } = await run((poll) => [
      passingCheck("Node 24 tests"),
      poll < 3 ? pendingCheck("CodeRabbit") : passingCheck("CodeRabbit"),
    ]);
    expect(verdict.kind).toBe("READY");
    expect(emitted.filter((v) => v.kind === "WAITING")).toHaveLength(3);
  });

  it("does not wait for an absent status unless --require-coderabbit", async () => {
    const checks = () => [passingCheck("Node 24 tests")];
    expect((await run(checks)).verdict.kind).toBe("READY");
    const required = await run(checks, { requireCoderabbit: true });
    expect(required.verdict).toMatchObject({
      kind: "TIMEOUT",
      reason: { kind: "coderabbit-not-reviewed" },
    });
  });

  it("waits for a status that appears late when --require-coderabbit is set", async () => {
    const { verdict } = await run(
      (poll) =>
        poll < 2
          ? [passingCheck("Node 24 tests")]
          : [passingCheck("Node 24 tests"), passingCheck("CodeRabbit")],
      { requireCoderabbit: true }
    );
    expect(verdict.kind).toBe("READY");
  });

  it("--coderabbit-wait 0 disables the gate", async () => {
    const { verdict } = await run(
      () => [passingCheck("Node 24 tests")],
      { requireCoderabbit: true, coderabbitWait: 0 }
    );
    expect(verdict.kind).toBe("READY");
  });
});
