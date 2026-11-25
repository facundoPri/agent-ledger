import { describe, expect, it } from "bun:test";
import { runSimple, type WatchClock } from "./policy.ts";
import { failedCheck, fakeReader, passingCheck, pendingCheck } from "./fakes.test-helper.ts";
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
      if (poll > 200) throw new Error("watcher never terminated");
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

const ci = (state: "pass" | "pending" = "pass") =>
  state === "pass" ? passingCheck("Node 24 tests") : pendingCheck("Node 24 tests");
const codeRabbit = (state: "pass" | "pending") =>
  state === "pass" ? passingCheck("CodeRabbit") : pendingCheck("CodeRabbit");
const coderabbitWaits = (emitted: readonly ProgressVerdict[]) =>
  emitted.filter(
    (v) => v.kind === "WAITING" && v.reason.kind === "coderabbit"
  ).length;

describe("CodeRabbit gate", () => {
  it("reports it did not review the head when the status stays pending past the cap", async () => {
    const { verdict, polls, emitted } = await run(() => [ci(), codeRabbit("pending")]);
    expect(verdict).toMatchObject({
      kind: "TIMEOUT",
      reason: { kind: "coderabbit-not-reviewed" },
    });
    expect(polls).toBe(13);
    expect(coderabbitWaits(emitted)).toBe(12);
  });

  it("returns READY once the status passes inside the cap", async () => {
    const { verdict, emitted } = await run((poll) => [
      ci(),
      codeRabbit(poll < 3 ? "pending" : "pass"),
    ]);
    expect(verdict.kind).toBe("READY");
    expect(coderabbitWaits(emitted)).toBe(3);
  });

  it("does not wait for an absent status unless --require-coderabbit", async () => {
    const checks = () => [ci()];
    const plain = await run(checks);
    expect(plain.verdict.kind).toBe("READY");
    expect(plain.polls).toBe(1);
    const required = await run(checks, { requireCoderabbit: true });
    expect(required.verdict).toMatchObject({
      kind: "TIMEOUT",
      reason: { kind: "coderabbit-not-reviewed" },
    });
  });

  it("waits for a status that appears late when --require-coderabbit is set", async () => {
    const { verdict, polls, emitted } = await run(
      (poll) => (poll < 2 ? [ci()] : [ci(), codeRabbit("pass")]),
      { requireCoderabbit: true }
    );
    expect(verdict.kind).toBe("READY");
    expect(polls).toBe(3);
    expect(emitted.find((v) => v.kind === "WAITING")).toMatchObject({
      reason: { kind: "coderabbit", state: "missing" },
    });
  });

  it("--coderabbit-wait 0 disables the gate", async () => {
    const { verdict, polls } = await run(() => [ci(), codeRabbit("pending")], {
      coderabbitWait: 0,
      timeout: 120,
    });
    expect(polls).toBeGreaterThan(1);
    expect(verdict).toMatchObject({
      kind: "TIMEOUT",
      reason: { kind: "pending-checks" },
    });
  });

  it("keeps slow CI as pending-checks and never blames CodeRabbit for it", async () => {
    const { verdict, emitted } = await run(
      () => [ci("pending"), codeRabbit("pending")],
      { timeout: 1000 }
    );
    expect(verdict).toMatchObject({
      kind: "TIMEOUT",
      reason: { kind: "pending-checks" },
    });
    expect(coderabbitWaits(emitted)).toBe(0);
  });

  it("starts the cap once only CodeRabbit is pending, counted from watcher start", async () => {
    const { verdict, emitted } = await run((poll) =>
      poll < 5 ? [ci("pending"), codeRabbit("pending")] : [ci(), codeRabbit("pending")]
    );
    expect(verdict).toMatchObject({
      kind: "TIMEOUT",
      reason: { kind: "coderabbit-not-reviewed" },
    });
    expect(coderabbitWaits(emitted)).toBe(7);
  });

  it("honours --timeout while the gate waits", async () => {
    const { verdict, polls } = await run(() => [ci(), codeRabbit("pending")], {
      timeout: 180,
    });
    expect(verdict).toMatchObject({
      kind: "TIMEOUT",
      reason: { kind: "coderabbit-not-reviewed" },
    });
    expect(polls).toBeLessThan(13);
  });

  it("a second CodeRabbit-named check that is pending is not hidden by a passed one", async () => {
    const { verdict } = await run(() => [
      ci(),
      passingCheck("CodeRabbit"),
      pendingCheck("CodeRabbit review"),
    ]);
    expect(verdict).toMatchObject({
      kind: "TIMEOUT",
      reason: { kind: "coderabbit-not-reviewed" },
    });
  });

  it("names the PR that is waiting as the frontier in stack mode", async () => {
    const second: PrContext = { ...context, number: parsePrNumber(2) };
    let now = 0;
    const emitted: ProgressVerdict[] = [];
    const base = fakeReader();
    const reader = {
      ...base,
      async checksFastPath(requested: PrContext) {
        return {
          kind: "checks" as const,
          checks:
            requested.number === 2
              ? [ci(), codeRabbit("pending")]
              : [ci(), codeRabbit("pass")],
        };
      },
    };
    const clock: WatchClock = {
      now: () => now,
      observedAt: () => "t",
      sleep: async (seconds) => {
        now += seconds;
      },
    };
    await runSimple({
      dependencies: { reader, clock, emit: (v) => emitted.push(v) },
      contexts: [context, second],
      mode: "stack",
      statusOnly: false,
      options: { ...options, coderabbitWait: 120 },
    });
    const waiting = emitted.find(
      (v) => v.kind === "WAITING" && v.reason.kind === "coderabbit"
    );
    expect(waiting).toMatchObject({ frontier: { number: 2 } });
  });

  it("a failing check still blocks before the CodeRabbit wait", async () => {
    const { verdict } = await run(() => [failedCheck("Node 24 tests"), codeRabbit("pending")]);
    expect(verdict.kind).toBe("BLOCKER");
  });
});
