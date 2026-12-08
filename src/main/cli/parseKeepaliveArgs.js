const COMMANDS = ['status', 'check', 'probe-talent', 'revive'];
const HELP = '用法：cli keepalive status|check|probe-talent|revive [--json] [--force]';

export function parseKeepaliveArgs(args) {
  if (!args.length || args.includes('--help')) return { help: true };
  const [command, ...flags] = args;
  if (!COMMANDS.includes(command)) throw new Error(HELP);
  const allowed = command === 'revive' ? ['--json', '--force'] : ['--json'];
  if (flags.some((flag) => !allowed.includes(flag))) throw new Error(HELP);
  return {
    check: command === 'check',
    action: command,
    force: flags.includes('--force'),
  };
}

export { HELP as keepaliveHelpText };
