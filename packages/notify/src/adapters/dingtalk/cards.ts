import type { NotifyCardIR } from '../../card-ir.js';
import { resolutionBanner } from '../../card-ir.js';

const labels = { approve: '批准', reject: '打回', merge: '批准并合并', waive_ocr: '豁免 OCR', answer: '提交回答' };
const levels = { info: '信息', warning: '警告', danger: '危险', success: '成功' };

function content(card: NotifyCardIR) {
  const link = card.primaryUrl;
  return {
    title: [card.icon, card.title].filter(Boolean).join(' '),
    severity: [card.severity && levels[card.severity], card.badge].filter(Boolean).join(' · '),
    summary: card.summary ?? '',
    facts: (card.facts ?? []).map(([k, v]) => '- **' + k + '**：' + v).join('\n'),
    body: [card.body, card.details && [card.details.summary, card.details.content].join('\n'), card.approverHint].filter(Boolean).join('\n\n'),
    options: (card.options ?? []).map(o => o.index + '. ' + o.label + (o.recommended ? '（推荐）' : '') + (o.description ? ' — ' + o.description : '')).join('\n'),
    gitlabLink: link ? '[' + link.label + '](' + link.href + ')' : '',
    finalBanner: card.finalState ? resolutionBanner(card.finalState) : '',
  };
}

export function cardParamMap(card: NotifyCardIR) {
  const actions = card.finalState || !card.ticket ? [] : card.actions.flatMap(def => {
    const button = { action: def.action, label: def.confirmText ?? labels[def.action], input: def.input ?? 'none', answer: '' };
    const options = def.action === 'answer' ? (card.options ?? []).map(o => ({
      ...button, label: o.label + (o.recommended ? '（推荐）' : ''), input: 'none', answer: String(o.index),
    })) : [];
    return [...options, button];
  });
  return { ...content(card), refKind: card.ticket?.kind ?? '', refKey: card.ticket?.refKey ?? '',
    actions: JSON.stringify(actions), showReason: String(actions.some(a => a.input === 'required')) };
}

export function renderMarkdown(card: NotifyCardIR) {
  const { title, severity, summary, facts, body, options, gitlabLink, finalBanner } = content(card);
  return ['### ' + title, severity, summary, facts, body, options, gitlabLink, finalBanner].filter(Boolean).join('\n\n');
}
