import { resolvePublishPlatform } from '../../shared/publishPlatforms.js';

export const reviewHelp = '用法：cli review [--days 30] [--platform all|dy|sph] [--group 名称] [--format md|csv|json] [--source 统计目录] [--out 文件]';

export function parseReviewArgs(args) {
  if (args.includes('--help') || args.includes('-h')) return { help: true };
  const values = { days: '30', platform: 'all', group: '', format: 'md', out: '', source: '' };
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].slice(2);
    if (!args[i].startsWith('--') || !Object.hasOwn(values, key) || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error(`无法解析复盘参数 ${args[i]}`);
    }
    values[key] = args[i + 1];
  }
  if (!/^\d+$/.test(values.days) || Number(values.days) > 3650 || Number(values.days) < 1) throw new Error('--days 须为 1 到 3650 的整数');
  if (!['md', 'csv', 'json'].includes(values.format)) throw new Error('--format 须为 md、csv 或 json');
  const platform = values.platform === 'all' ? null : resolvePublishPlatform(values.platform);
  if (values.platform !== 'all' && !platform) throw new Error('未知平台');
  return { ...values, days: Number(values.days), platform };
}
