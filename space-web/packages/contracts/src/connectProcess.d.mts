type Environment = Record<string, string | undefined>;
export function packEnv(env: Environment): Environment;
export function findExecutable(name: string, env?: Environment): string | undefined;
export function runPackCli(bin: string, args: string[], timeoutMs: number): Promise<string>;
