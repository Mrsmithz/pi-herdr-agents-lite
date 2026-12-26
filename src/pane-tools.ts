import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import * as pi from '@earendil-works/pi-coding-agent';
import { leasedCommand } from './shell-lease.ts';
import type { ChildRuntime } from './child.ts';
import type { LaunchRequest } from './launch.ts';

function executable(path: string) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function searchBinary(agentDir: string, name: 'rg' | 'fd') {
  const local = join(agentDir, 'bin', name);
  if (existsSync(local)) return executable(local);
  const paths = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  return paths.some(dir => executable(join(dir, name)) || (name === 'fd' && executable(join(dir, 'fdfind'))));
}

export async function paneTools(tools: LaunchRequest['tools'], shellLease?: string): Promise<ChildRuntime['createTool']> {
  const allowed = new Set(tools);
  if (!allowed.size) return () => undefined;
  return (name, cwd) => {
    if (!allowed.has(name)) return undefined;
    switch (name) {
      case 'read': return pi.createReadTool(cwd);
      case 'write': return pi.createWriteTool(cwd);
      case 'edit': return pi.createEditTool(cwd);
      case 'ls': return pi.createLsTool(cwd);
      case 'bash':
        if (!executable('/bin/bash') || !executable('/usr/bin/flock')) return undefined;
        return pi.createBashTool(cwd, { shellPath: '/bin/bash',
          spawnHook: context => shellLease ? { ...context, command: leasedCommand(shellLease, context.command) } : context,
        });
      case 'grep': return searchBinary(pi.getAgentDir(), 'rg') ? pi.createGrepTool(cwd) : undefined;
      case 'find': return searchBinary(pi.getAgentDir(), 'fd') ? pi.createFindTool(cwd) : undefined;
    }
  };
}
