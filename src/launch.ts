import { types } from "node:util";

export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const codingTools = ["read", "write", "edit", "bash", "grep", "find", "ls"] as const;

export interface LaunchRequest {
  name: string;
  task: string;
  model: string;
  thinking: (typeof thinkingLevels)[number];
  tools: (typeof codingTools)[number][];
  cwd?: string;
  instructions?: string;
  worktree?: { branch: string; base: string };
}

const messages = {
  INVALID_RESUME: "Resume requires an execution ID and accepts only an optional nonblank message.",
  INVALID_REQUEST: "Launch must be a plain object with only the supported launch fields.",
  INVALID_NAME: "Name must be a nonblank string.",
  INVALID_TASK: "Task must be a nonblank string.",
  INVALID_MODEL: "Model must be an exact provider/model-id selector.",
  UNSUPPORTED_THINKING: "Thinking must be off, minimal, low, medium, high, xhigh or max.",
  INVALID_TOOLS: "Tools must be a plain array of coding tool names.",
  UNKNOWN_TOOL: "Tools contains an unsupported coding tool.",
  DUPLICATE_TOOL: "Tools must not contain duplicates.",
  INVALID_CWD: "Cwd must be a nonblank string without control characters.",
  INVALID_INSTRUCTIONS: "Instructions must be a nonblank string.",
  INVALID_WORKTREE: "Worktree must be a plain object with only branch and optional base.",
  INVALID_BRANCH: "Worktree branch must be a safe Git branch name.",
  INVALID_BASE: "Worktree base must be a nonblank revision without control characters or a leading dash.",
} as const;

export type LaunchErrorCode = keyof typeof messages;

export class ToolDenied extends Error {
  readonly code = "TOOL_DENIED";

  constructor(denied: LaunchRequest["tools"], resuming: boolean) {
    const hint = resuming ? "Resume requires the original tool permissions." : "Request only active parent tools.";
    super(`Parent session does not allow: ${denied.join(", ")}. No child started. ${hint}`);
  }
}

export class LaunchError extends Error {
  readonly code: LaunchErrorCode;

  constructor(code: LaunchErrorCode) {
    super(messages[code]);
    this.name = "LaunchError";
    this.code = code;
  }
}

function isObject(input: unknown): input is object {
  return input !== null && typeof input === "object" && !types.isProxy(input);
}

function dataValue(input: object, key: PropertyKey, code: LaunchErrorCode): unknown {
  const property = Object.getOwnPropertyDescriptor(input, key);
  if (!property?.enumerable || !Object.hasOwn(property, "value")) {
    throw new LaunchError(code);
  }
  return property.value;
}

function fields(input: unknown, allowed: readonly string[], code: LaunchErrorCode): Map<string, unknown> {
  if (!isObject(input) || Array.isArray(input)) throw new LaunchError(code);
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) throw new LaunchError(code);

  const result = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !allowed.includes(key)) throw new LaunchError(code);
    result.set(key, dataValue(input, key, code));
  }
  return result;
}

function nonblank(value: unknown, code: LaunchErrorCode): string {
  if (typeof value !== "string" || value.trim() === "") throw new LaunchError(code);
  return value;
}

const control = /\p{Cc}/u;

function parseModel(input: unknown): string {
  const model = nonblank(input, "INVALID_MODEL");
  const [provider, ...path] = model.split("/");
  if (
    !provider || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(provider) ||
    path.length === 0 ||
    path.some((part) => !part || part === "." || part === ".." || /[\s\p{Cc}\p{Cf}*?\[\]\\#,|;]/u.test(part))
  ) {
    throw new LaunchError("INVALID_MODEL");
  }
  return model;
}

function parseTools(input: unknown): LaunchRequest["tools"] {
  if (!isObject(input) || !Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) {
    throw new LaunchError("INVALID_TOOLS");
  }
  if (Reflect.ownKeys(input).length !== input.length + 1) throw new LaunchError("INVALID_TOOLS");

  const result: LaunchRequest["tools"] = [];
  for (let index = 0; index < input.length; index++) {
    const value = dataValue(input, index, "INVALID_TOOLS");
    const tool = codingTools.find((candidate) => candidate === value);
    if (!tool) throw new LaunchError("UNKNOWN_TOOL");
    if (result.includes(tool)) throw new LaunchError("DUPLICATE_TOOL");
    result.push(tool);
  }
  return result;
}

function parseWorktree(input: unknown): NonNullable<LaunchRequest["worktree"]> {
  const worktree = fields(input, ["branch", "base"], "INVALID_WORKTREE");
  const branch = nonblank(worktree.get("branch"), "INVALID_BRANCH");
  if (
    /[^\p{L}\p{M}\p{N}._/+\-]/u.test(branch) ||
    branch.startsWith("-") || branch === "HEAD" || branch.includes("..") || branch.endsWith(".") ||
    branch.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
  ) {
    throw new LaunchError("INVALID_BRANCH");
  }

  const base = worktree.has("base") ? nonblank(worktree.get("base"), "INVALID_BASE") : "HEAD";
  if (base.trim() !== base || base.startsWith("-") || control.test(base)) throw new LaunchError("INVALID_BASE");
  return { branch, base };
}

export function parseResume(input: unknown) {
  const request = fields(input, ["executionId", "message"], "INVALID_RESUME");
  const executionId = nonblank(request.get("executionId"), "INVALID_RESUME");
  const message = request.has("message") ? nonblank(request.get("message"), "INVALID_RESUME") : undefined;
  return { executionId, message };
}

export function parseLaunch(input: unknown): LaunchRequest {
  const request = fields(input, ["name", "task", "model", "thinking", "tools", "cwd", "instructions", "worktree"], "INVALID_REQUEST");
  const name = nonblank(request.get("name"), "INVALID_NAME");
  if (control.test(name)) throw new LaunchError("INVALID_NAME");
  const task = nonblank(request.get("task"), "INVALID_TASK");
  const model = parseModel(request.get("model"));
  const effort = request.get("thinking");
  const thinking = thinkingLevels.find((level) => level === effort);
  if (!thinking) throw new LaunchError("UNSUPPORTED_THINKING");

  const launch: LaunchRequest = { name, task, model, thinking, tools: parseTools(request.get("tools")) };
  if (request.has("cwd")) {
    const cwd = nonblank(request.get("cwd"), "INVALID_CWD");
    if (control.test(cwd)) throw new LaunchError("INVALID_CWD");
    launch.cwd = cwd;
  }
  if (request.has("instructions")) launch.instructions = nonblank(request.get("instructions"), "INVALID_INSTRUCTIONS");
  if (request.has("worktree")) launch.worktree = parseWorktree(request.get("worktree"));
  return launch;
}
