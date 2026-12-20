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
