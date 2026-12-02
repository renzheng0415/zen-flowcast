import fs from 'node:fs/promises';
import path from 'node:path';
import store from '../services/dataStats/store.js';
import { analyzeReviews, buildReviewMarkdown, buildReviewCsv } from '../../shared/reviewAnalytics.js';
import { parseReviewArgs, reviewHelp } from './parseReviewArgs.js';

function dayString(value) {
  const pad = (part) => String(part).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

export async function runReviewCli(args) {
  let input;
  try { input = parseReviewArgs(args); }
  catch (error) { console.error(error.message); return 2; }
  if (input.help) { console.log(reviewHelp); return 0; }
  try {
    const today = new Date();
    const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - input.days + 1);
    const report = analyzeReviews(store.listAllWorksForReview(input.source ? path.resolve(input.source) : undefined), {
      startDate: dayString(start), endDate: dayString(today),
      platforms: input.platform ? [input.platform] : [], groups: input.group ? [input.group] : [],
    });
    const content = input.format === 'csv' ? buildReviewCsv(report)
      : input.format === 'md' ? buildReviewMarkdown(report) : JSON.stringify(report, null, 2);
    if (input.out) await fs.writeFile(input.out, content, { encoding: 'utf8', flag: 'wx' });
    else process.stdout.write(content.endsWith('\n') ? content : `${content}\n`);
    return 0;
  } catch (error) { console.error(`无法生成复盘：${error.message}`); return 1; }
}
