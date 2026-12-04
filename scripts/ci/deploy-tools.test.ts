import { describe, expect, it } from "vitest";
import { run } from "./deploy-tools.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const DIGEST = `sha256:${"c".repeat(64)}`;
const REGISTRY = "123456789012.dkr.ecr.us-east-2.amazonaws.com";
const REF = `${REGISTRY}/aireport-staging@${DIGEST}`;
const described = (image = REF) => JSON.stringify({ service: { status: { statusCode: "ACTIVE" }, activeConfigurations: [{ primaryContainer: { image, containerPort: 3000, secrets: [{ name: "A", valueFrom: "arn" }] }, ingressPaths: [{ accessType: "PUBLIC", endpoint: "x1.ecs.us-east-2.on.aws" }] }] } });

describe("deploy-tools", () => {
  it("prints one validated value per command", () => {
    expect(run(["tag", SHA])).toEqual({ code: 0, out: "sha-0123456789ab" });
    expect(run(["digest-ok", DIGEST])).toEqual({ code: 0, out: DIGEST });
    expect(run(["image-ref", REGISTRY, "aireport-staging", DIGEST])).toEqual({ code: 0, out: REF });
    expect(run(["current-image"], described())).toEqual({ code: 0, out: REF });
    expect(run(["origin"], described())).toEqual({ code: 0, out: "https://x1.ecs.us-east-2.on.aws" });
    expect(run(["active"], described()).code).toBe(0);
    const next = `${REGISTRY}/aireport-staging@sha256:${"d".repeat(64)}`;
    const container = JSON.parse(run(["container", next], described()).out!);
    expect(container).toEqual({ image: next, containerPort: 3000, secrets: [{ name: "A", valueFrom: "arn" }] });
  });
  it("refuses with exit 1 and prints nothing for bad input, never an AWS answer", () => {
    expect(run(["tag", "abc"])).toEqual({ code: 1 });
    expect(run(["digest-ok", "latest"])).toEqual({ code: 1 });
    expect(run(["image-ref", "evil.com", "r", DIGEST])).toEqual({ code: 1 });
    expect(run(["current-image"], described("nginx:latest"))).toEqual({ code: 1 });
    expect(run(["current-image"], "not json")).toEqual({ code: 1 });
    expect(run(["container", "nginx:latest"], described())).toEqual({ code: 1 });
    expect(run(["origin"], JSON.stringify({ service: { activeConfigurations: [{ ingressPaths: [{ accessType: "PUBLIC", endpoint: "evil.example.com" }] }] } }))).toEqual({ code: 1 });
    expect(run(["active"], JSON.stringify({ service: { status: { statusCode: "DRAINING" } } }))).toEqual({ code: 1 });
  });
  it("scan-counts prints the counts and exits 1 only for a critical finding", () => {
    expect(run(["scan-counts"], JSON.stringify({ findingSeverityCounts: { HIGH: 2, LOW: 1 } }))).toEqual({ code: 0, out: "critical=0 high=2 medium=0 low=1 other=0" });
    expect(run(["scan-counts"], JSON.stringify({ findingSeverityCounts: { CRITICAL: 1 } }))).toEqual({ code: 1, out: "critical=1 high=0 medium=0 low=0 other=0" });
  });
  it("an unknown command is a usage error", () => {
    expect(run(["frobnicate"]).code).toBe(2);
    expect(run([]).code).toBe(2);
  });
});
