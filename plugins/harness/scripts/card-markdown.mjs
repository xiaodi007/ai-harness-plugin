import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CARD_FENCE = /^\s*(```|~~~)/;
export const CARD_HEADING = /^##\s+(.+?)\s*$/;
export const CARD_STATUS = /^\s*[-*]\s*状态\s*[:：]\s*(\w+)/;

export function stripCardComments(text) {
  return text.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
}

const LEVELS = ['已发现', '已设计', '已落地', '已验证', '未验证'];
export const EVIDENCE_LINE = new RegExp(`^\\s*[-*]\\s*\\[(${LEVELS.join('|')})\\]\\s*(.+)$`);
export const FIELD_LINE = /^\s*[-*]\s*(?:\*\*)?([^：:*]+?)(?:\*\*)?\s*[:：]\s*(.*)$/;
// 模板占位：<…> 整段或只有省略号。
const PLACEHOLDER = /^<[^>]*>$|^(?:…|\.\.\.)$/;
export const RULE_ID = /\b[A-Z][A-Z0-9]*-\d+\b/g;

// 去掉代码围栏和 HTML 注释后按「## 标题」分节；节外的行归到 ''。
export function sections(text) {
  const out = new Map([['', []]]);
  let current = '';
  let fenced = false;
  const body = stripCardComments(text);
  for (const line of body.split('\n')) {
    if (CARD_FENCE.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const heading = line.match(CARD_HEADING);
    if (heading) { current = heading[1]; if (!out.has(current)) out.set(current, []); continue; }
    out.get(current).push(line);
  }
  return out;
}

export const filled = (value) => Boolean(value) && !PLACEHOLDER.test(value.trim());
export const findSection = (map, word) => [...map.keys()].find((key) => key.includes(word));

// 表格第一行当表头跳过；其余数据行里只要有一个格子不是空/占位就算填好。
export function field(map, sectionWord, name) {
  const key = findSection(map, sectionWord);
  if (key === undefined) return undefined;
  for (const line of map.get(key)) {
    const match = line.match(FIELD_LINE);
    if (match && match[1].trim() === name) return match[2].trim();
  }
  return undefined;
}

export function cardStatus(text) {
  for (const line of sections(text).get('')) {
    const match = line.match(CARD_STATUS);
    if (match) return match[1];
  }
  return null;
}


const self = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (self && process.argv.includes('--self-test')) {
  const fence = String.fromCharCode(96).repeat(3);
  const map = sections(['<!-- - 状态：dropped -->', fence, '- 状态：waiting', fence,
    '- 状态：active', '## 契约', '- **改什么**：导出', ''].join('\n'));
  assert.deepEqual(map.get('').filter(Boolean), ['- 状态：active']);
  assert.equal(field(map, '契约', '改什么'), '导出');
  assert.equal(filled('<待填>'), false);
  console.log('任务卡 Markdown 分节与字段检查通过');
}
