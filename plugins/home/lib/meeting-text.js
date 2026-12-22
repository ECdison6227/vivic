export const MIN_LLM_SUMMARY_SPEECH_CHARS = 8;

export function stripMeetingTimestamps(text) {
  return String(text ?? '').split(/\r\n?|[\n\u2028\u2029]/)
    .map(line => line.replace(/^\s*\[?\d{1,2}(?::\d{2}){1,2}\]?\s*/, ''))
    .join('\n');
}

export function countMeaningfulMeetingChars(text) {
  // 按 Unicode 码点计数，排除空白、标点、符号和表情中的连接符、变体选择符。
  const speech = stripMeetingTimestamps(text).replace(/[^\p{L}\p{N}]+/gu, '');
  return [...speech].length;
}

export const MEETING_TEMPLATES = Object.freeze({
  general: { name: '通用纪要', focus: '概括议题、关键讨论、决议和后续待办。' },
  standup: { name: '例会周会', focus: '按成员或工作项梳理已完成的进展、阻塞、下阶段计划和需要的协助。' },
  client: { name: '客户沟通', focus: '区分客户需求、顾虑和我方承诺，提炼双方确认的交付范围与跟进时间。' },
  review: { name: '项目评审', focus: '梳理方案取舍、评审结论、风险、待改事项和验收条件，区分建议与已通过的决定。' },
  interview: { name: '访谈面试', focus: '按提问与回答归纳受访者的经历、观点、具体事例和待追问的问题，区分自述与评价。' },
});

export function normalizeMeetingTemplate(value) {
  return typeof value === 'string' && Object.hasOwn(MEETING_TEMPLATES, value) ? value : 'general';
}

export function meetingFocus(value) {
  const { name, focus } = MEETING_TEMPLATES[normalizeMeetingTemplate(value)];
  return `整理重点（${name}）：${focus}`;
}
