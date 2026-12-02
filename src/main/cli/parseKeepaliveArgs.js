export function parseKeepaliveArgs(args) {
  if (!args.length || args.includes('--help')) return { help: true };
  const [command, ...flags] = args;
  if (!['status', 'check'].includes(command) || flags.some((flag) => flag !== '--json')) {
    throw new Error('用法：cli keepalive status|check [--json]');
  }
  return { check: command === 'check' };
}
