import assert from "node:assert/strict";
import test from "node:test";
import {
  ApprovalGate,
  hashApprovalConfig,
} from "../../guardrails/approval_gate.js";
import { ApprovalError } from "../../src/errors.js";
import { StateStore } from "../../src/state-store.js";

test("approval is exact-bound, one-time, and replay resistant", () => {
  const store = new StateStore(":memory:");
  const gate = new ApprovalGate(store);
  const input = { batch: 8, workers: 0 };
  const binding = {
    workspaceId: "ws",
    runId: "run",
    action: "start-training",
    configHash: hashApprovalConfig(input),
  };
  const approval = gate.grant(binding, "operator@example.test");
  assert.equal(
    gate.consume(approval.approvalId, binding).approvalId,
    approval.approvalId,
  );
  assert.throws(
    () => gate.consume(approval.approvalId, binding),
    (error: unknown) =>
      error instanceof ApprovalError && error.code === "APPROVAL_REPLAY",
  );
  store.close();
});

test("approval rejects missing, changed config, and expired records", () => {
  const store = new StateStore(":memory:");
  const gate = new ApprovalGate(store);
  const binding = {
    workspaceId: "ws",
    runId: "run",
    action: "retry-training",
    configHash: hashApprovalConfig({ batch: 4 }),
  };
  assert.throws(() => gate.consume(undefined, binding), /required/i);
  const changed = gate.grant(binding, "operator");
  assert.throws(
    () =>
      gate.consume(changed.approvalId, {
        ...binding,
        configHash: hashApprovalConfig({ batch: 2 }),
      }),
    /not bound/i,
  );
  const expired = gate.grant(binding, "operator", -1);
  assert.throws(
    () => gate.consume(expired.approvalId, binding),
    (error: unknown) =>
      error instanceof ApprovalError && error.code === "APPROVAL_EXPIRED",
  );
  const denied = gate.grant(binding, "operator");
  gate.deny(denied.approvalId);
  assert.throws(
    () => gate.consume(denied.approvalId, binding),
    (error: unknown) =>
      error instanceof ApprovalError && error.code === "APPROVAL_DENIED",
  );
  store.close();
});
