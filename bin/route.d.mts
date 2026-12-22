export function route(args: string[], tty: { stdinTTY?: boolean; stdoutTTY?: boolean }): { program: 'help' | 'version' | 'cli' | 'tui' | 'error'; args?: string[]; message?: string };
export const HELP: string;
