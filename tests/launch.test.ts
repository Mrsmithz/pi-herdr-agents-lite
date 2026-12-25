import assert from "node:assert/strict";
import { test } from "node:test";
import { LaunchError, parseLaunch, type LaunchErrorCode } from "../src/launch.ts";

const required = {
  name: "auth review",
  task: "  Review authentication.\n\nKeep this formatting.\n",
  model: "openrouter/anthropic/claude-sonnet-4:thinking",
  thinking: "medium",
  tools: [],
};

function rejects(input: unknown, code: LaunchErrorCode): void {
  assert.throws(() => parseLaunch(input), (error) => error instanceof LaunchError && error.code === code);
}

test("parses the exact required shape and preserves task text", () => {
  assert.deepEqual(parseLaunch(required), required);
  const record = Object.assign(Object.create(null), required);
  assert.deepEqual(parseLaunch(record), required);
});

test("preserves tool order and copies nested data", () => {
  const tools = ["ls", "grep", "find", "read", "edit", "write", "bash"];
  const worktree = { branch: "agents/auth-review.v1", base: "refs/tags/v1~2" };
  const input = { ...required, tools, worktree, cwd: "./path with spaces", instructions: "  Consider edge cases.\n" };
  const before = structuredClone(input);
  const parsed = parseLaunch(input);
  assert.deepEqual(parsed, before);
  parsed.tools.reverse();
  assert.ok(parsed.worktree);
  parsed.worktree.branch = "other";
  assert.deepEqual(input, before);
  const fresh = parseLaunch(input);
  tools.pop();
  worktree.base = "HEAD";
  assert.deepEqual(fresh, before);
});

test("defaults base only for a supplied worktree", () => {
  const worktree = Object.freeze({ branch: "feature/agent-launch" });
  assert.deepEqual(parseLaunch({ ...required, worktree }).worktree, { ...worktree, base: "HEAD" });
  assert.equal(Object.hasOwn(parseLaunch(required), "worktree"), false);
});

test("rejects missing fields, blank strings and invalid optional values", () => {
  for (const [key, code] of [
    ["name", "INVALID_NAME"], ["task", "INVALID_TASK"], ["model", "INVALID_MODEL"],
    ["thinking", "UNSUPPORTED_THINKING"], ["tools", "INVALID_TOOLS"],
  ] as const) {
    const { [key]: omitted, ...input } = required;
    rejects(input, code);
  }
  for (const blank of ["", "  \t\n", null, 1]) {
    rejects({ ...required, name: blank }, "INVALID_NAME");
    rejects({ ...required, task: blank }, "INVALID_TASK");
    rejects({ ...required, cwd: blank }, "INVALID_CWD");
    rejects({ ...required, instructions: blank }, "INVALID_INSTRUCTIONS");
  }
  rejects({ ...required, name: "label\x1b[31m" }, "INVALID_NAME");
  rejects({ ...required, cwd: "path\0" }, "INVALID_CWD");
  rejects({ ...required, worktree: undefined }, "INVALID_WORKTREE");
});

test("requires an explicit exact model and thinking level", () => {
  for (const model of [
    "", "auto", "provider:model", "/model", "provider/", "provider//model", "provider/model/",
    "provider/../model", " provider/model", "provider\n/model", "provider/model\n", "provider/\u0085model",
    "provider/*", "https://host/model", "provider/model?x", "provider\\id/model",
    "provider/model,other/model", "provider/model|other/model",
  ]) {
    rejects({ ...required, model }, "INVALID_MODEL");
  }
  for (const thinking of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(parseLaunch({ ...required, thinking }).thinking, thinking);
  }
  for (const thinking of ["inherit", "auto", "Medium", "medium ", 1]) {
    rejects({ ...required, thinking }, "UNSUPPORTED_THINKING");
  }
});

test("rejects unknown and duplicate tools and arrays that are not plain data", () => {
  rejects({ ...required, tools: ["agent_launch"] }, "UNKNOWN_TOOL");
  rejects({ ...required, tools: ["read", "read"] }, "DUPLICATE_TOOL");
  rejects({ ...required, tools: "read" }, "INVALID_TOOLS");
  rejects({ ...required, tools: Array(1) }, "INVALID_TOOLS");
  rejects({ ...required, tools: Object.assign(["read"], { extra: true }) }, "INVALID_TOOLS");
  const tools = Object.defineProperty(["read"], "0", {
    get() { assert.fail("Tool getter ran"); },
  });
  rejects({ ...required, tools }, "INVALID_TOOLS");
});

test("rejects unknown fields and non-plain objects without invoking accessors or proxy traps", () => {
  rejects(null, "INVALID_REQUEST");
  rejects([], "INVALID_REQUEST");
  rejects(Object.create(required), "INVALID_REQUEST");
  rejects({ ...required, extra: true }, "INVALID_REQUEST");
  rejects({ ...required, [Symbol("extra")]: true }, "INVALID_REQUEST");
  rejects(Object.defineProperty({ ...required }, "extra", { value: true }), "INVALID_REQUEST");
  rejects({ ...required, get task() { return assert.fail("Task getter ran"); } }, "INVALID_REQUEST");
  rejects(new Proxy(required, { ownKeys() { assert.fail("Proxy trap ran"); } }), "INVALID_REQUEST");
  rejects({ ...required, worktree: { branch: "ok", extra: true } }, "INVALID_WORKTREE");
});

test("rejects unsafe branches and malformed bases", () => {
  for (const branch of [
    undefined, "", "HEAD", "-flag", "@{-1}", ".hidden", "team/.hidden", "foo.lock/bar", "a..b",
    "a//b", "/a", "a/", "a.", "a b", "a\nb", "a\\b", "a;echo", "a$(echo)", "a?b", "a*b",
    "a:b", "a~b", "a^b", "a[b",
  ]) {
    rejects({ ...required, worktree: { branch } }, "INVALID_BRANCH");
  }
  for (const base of [undefined, "", " HEAD", "HEAD\n", "-flag", 1]) {
    rejects({ ...required, worktree: { branch: "ok", base } }, "INVALID_BASE");
  }
});

test("errors do not disclose request content or unknown keys", () => {
  const secret = "private-launch-content";
  for (const input of [{ ...required, [secret]: true }, { ...required, tools: [secret] }, { ...required, model: secret }]) {
    assert.throws(() => parseLaunch(input), (error) => {
      assert.ok(error instanceof LaunchError);
      assert.ok(error.message.length > 0);
      assert.ok(!error.message.includes(secret));
      return true;
    });
  }
});
