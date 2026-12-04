import { isKnownCoreBlock, type CoreCard, type MindNode } from "@vivic/contracts";

const STAGE_STATE_LABEL = {
  done: "已完成",
  current: "进行中",
  todo: "待开始",
  blocked: "受阻",
} as const;

function formatDeadline(date?: string | { at: number; allDay: boolean }) {
  if (!date) return undefined;
  if (typeof date === "string") return date;
  const dt = new Date(date.at);
  return date.allDay ? dt.toLocaleDateString("zh-CN") : dt.toLocaleString("zh-CN");
}

function mindLines(node: MindNode, depth = 0): string[] {
  const indent = "  ".repeat(depth);
  return [`${indent}- ${node.label}`, ...(node.children?.flatMap(child => mindLines(child, depth + 1)) ?? [])];
}

const SCHEME_URL_RE = /^(?:https?|ftp):\/\/[A-Za-z0-9-]/i;
const PATH_BOUNDARY_BEFORE_RE = /[\s:：,，。;；!！?？、()（）[\]【】「」『』《》"'“”‘’<>·=|]/;
const PATH_BOUNDARY_AFTER_RE = /^[\s,，。；！？、:：;；()（）[\]【】「」『』《》"'“”‘’<>·|`]/;
const SCHEME_OR_WWW_START_RE = /^(?:(?:https?|ftp):\/\/|www\.[A-Za-z0-9-]|(?:mailto|xmpp):)/i;
const EXPLICIT_PATH_START_RE = /^(?:[A-Za-z]:[/\\]|\\\\[A-Za-z0-9._-]+\\|~[/\\]|\.\.?[/\\]|\/(?=[A-Za-z0-9._~\u4e00-\u9fff`-]))/;
const REVISION_SUFFIX_RE = /^(?:(?:v|r|rc)\d+|(?:ver|rev|part|pt|vol|no|nr|num|id|ref|ch|sec|fig|ed|co|inc|ltd|corp|st|mr|dr)\d*)$/i;
const CLI_OPTION_RE = /^(?:(?:--[A-Za-z0-9][\w.-]*(?:=[^\s，。；！？、;`]*)?|-[A-Za-z0-9][^\s，。；！？、;`]*)(?=[\s，。；！？、;]|$)|[A-Za-z_]\w*=)/;
const EXECUTABLE_DIR_RE = /^(?:s?bin|libexec|scripts|tools)$/i;
const CLAUSE_LEAD_RE = /[:：]|请|^(?:查询|运行|执行|使用|核对|然后)|(?:按|参照|参考|采用|单价|总价|金额|税率|税额|汇率|数量|人数|合计|总计|小计|净额|运费|押金|余额|比例|系数|实付|应付|已付|未付|待付|预付|尾款|原价|现价|均价|差价|费率|利率|折合|共计)$/;
const INLINE_CODE_RE = /^(?:=|--?[A-Za-z]|(?:SELECT|WITH|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b)/i;
const URL_CONTINUATION_RE = /^(?:[&?][\w.%~-]+=|\.[A-Za-z][A-Za-z0-9]*(?=[&?#])|[/#])/;
const UNIT_NOTE_RE = /^(?:USD|CNY|RMB|EUR|GBP|JPY|HKD|TWD|SGD|AUD|CAD|VAT|tax|pcs?|items?|units?|kg|g|km|m|cm|mm|hr?s?|mins?|secs?)(?:\/[A-Za-z]+)?$/i;
const PROSE_FILENAME_RE = /(?:见|看|另存|转存|保存|导出|上传|下载|打开|运行|执行|调用|脚本|参照|参考|详见)(?:为|至|到|成|文件|附件|表格|报表|清单|脚本)?[A-Za-z0-9_]/;
const PROSE_LEAD_VERB_RE = /^(?:run|use|call|exec|execute|open|edit|see|check|view|read|write|copy|move|pass|set|add|load|test|try|with|from|via|in|on|at|to|for|by|of|as|and|or)$/i;
const PROSE_DIR_BREAK_WORD_RE = /^(?:into|onto|from|via|then|see|run|use|call|exec|execute|check|open|edit|view)$/i;
const UNIT_NUM_SEG_RE = /^\d+(?:\.\d+)?(?:元|块|角|分|万|亿|%|度|吨|千克|克|米|千米|件|次|人|户|笔|份|套|台|个|天|日|周|月|季|年|小时|分钟|秒|[A-Za-z]{1,4})$/;
const SINGLE_UNIT_WORD_RE = /^(?:[A-Za-z]|[人件次户笔份套台个天日周月季年])$/;
const CELL_REF_SEG_RE = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/;
const CELL_RANGE_RE = /(?:^|[^A-Za-z0-9_])(\$?[A-Z]{1,3}\$?[1-9]\d{0,6}):(\$?[A-Z]{1,3}\$?[1-9]\d{0,6})\b/gi;
const FORMULA_BOUNDARY_BEFORE_RE = /[\s:：,，。;；!！?？、(（\[【「『《"'“‘<·|]/;
const PATH_CONTINUATION_RE = /^(?:[/\\]|\.[A-Za-z0-9])/;
const NUMERIC_OPERAND_SEG_RE = /^\d+(?:\.\d+)?%?$/;
const FILE_EXT_RE = /^(?:pdf|xlsx?|csv|ofx|txt|qif|docx?|tsv|json|zip|xml|ya?ml|parquet|properties|bak|conf|ini|cfg|log|sql|md|html?|png|jpe?g|webp|svg|gz|tar|7z|rar|sh|py|js|ts|mp[34])$/i;
const DIRECTORY_WORD_RE = /^(?:users|home|var|opt|etc|tmp|shared|receipts?|invoices?|bills?|reports?|archives?|backups?|files?|docs?|output|input|config|data|logs?|attachments?|drafts?|finals?|pending|signed)$/i;
const DOCUMENT_LABEL_RE = /(?:原件|附件|文件|回单|单据|发票|账单|报表|归档|路径|目录|位置|格式|类型|表格|公式|\b(?:attachment|file|path|original|receipt|invoice|format|type|formula))$/i;
const PATH_LABEL_RE = /(?:归档配置|配置|参数|附件|原件|文件|路径|目录|备份|存档|位置|地址|文件夹|输出|输入|来源|目标|\b(?:attachment|file|path|original|receipt|invoice|backup|archive|location|address|directory|folder|output|input|source|target))$/i;

const COMMAND_SEPARATOR_RE = /[，。；！？、:：;|&]/;
const SHELL_RE = /^(?:sh|bash|zsh|dash|ksh|ash|csh|tcsh|fish|pwsh|powershell)$/i;
// A short option consumes the next word only if the first value-taking
// letter ends the cluster: sudo -Eu root, but sudo -uroot.
const WRAPPER_VALUE_OPTIONS: Record<string, RegExp> = {
  env: /^(?:-[^uCS-]*[uCS]|--unset|--chdir|--split-string)$/,
  sudo: /^(?:-[^ugChpRrTtD-]*[ugChpRrTtD]|--user|--group|--host|--prompt|--chroot|--role|--type|--chdir|--command-timeout|--close-from)$/,
  exec: /^-[^a-]*a$/,
  time: /^(?:-[^fo-]*[fo]|--format|--output)$/,
  nice: /^(?:-[^n-]*n|--adjustment)$/,
};

// Find the first command after assignments and wrappers.
function commandReceiverStart(text: string, clause: number): number {
  const word = /\s*((?:[^\s"'，。；！？、:：;|&]+|"[^"]*"|'[^']*')+)/y;
  word.lastIndex = clause;
  let wrapper = "";
  let needsValue = false;
  for (let match; (match = word.exec(text));) {
    const token = match[1];
    if (needsValue) {
      needsValue = false;
    } else if (/^[A-Za-z_]\w*=/.test(token)) {
      continue;
    } else if (wrapper && token.startsWith("-")) {
      needsValue = (token.startsWith("--") || /^-[A-Za-z]+$/.test(token)) && (WRAPPER_VALUE_OPTIONS[wrapper]?.test(token) ?? false);
    } else {
      const name = token.slice(token.lastIndexOf("/") + 1);
      if (!/^(?:env|sudo|command|exec|nohup|time|nice)$/.test(name)) return word.lastIndex - token.length;
      wrapper = name;
    }
  }
  return -1;
}

function shellCommandQuote(text: string, clause: number): number {
  const start = commandReceiverStart(text, clause);
  if (start < 0) return -1;
  const word = /([^\s"'，。；！？、:：;|&]+)\s+/y;
  word.lastIndex = start;
  const receiver = word.exec(text)?.[1];
  if (!receiver || !SHELL_RE.test(receiver.slice(receiver.lastIndexOf("/") + 1))) return -1;
  let needsOptionName = false;
  for (let match; (match = word.exec(text));) {
    const token = match[1];
    if (needsOptionName) {
      if (!/^[A-Za-z][\w-]*$/.test(token)) return -1;
      needsOptionName = false;
    } else {
      if (token === "--" || !/^[-+][A-Za-z-]+$/.test(token)) return -1;
      if (/^(?:-(?=[A-Za-z]*c)[A-Za-z]+|--command)$/.test(token) && /["']/.test(text[word.lastIndex] ?? "")) {
        return word.lastIndex;
      }
      needsOptionName = /^[-+][A-Za-z]*[oO]$/.test(token);
    }
  }
  return -1;
}

// Inspect only the adjacent label and its whitespace.
function followsLabel(text: string, start: number, label: RegExp): boolean {
  let end = start;
  while (end > 0 && /\s/.test(text[end - 1])) end--;
  if (!end || !/[:：]/.test(text[end - 1])) return false;
  let pos = end - 1;
  while (pos > 0 && /[\w\u4e00-\u9fff]/.test(text[pos - 1])) pos--;
  return label.test(text.slice(pos, end - 1));
}

function isCommandHead(text: string, start: number, end: number): boolean {
  const head = text.slice(start, end).replace(/^["'](?=[A-Za-z_])/, "");
  if (!/^(?:[A-Za-z_][\w.-]*|[.~]*\/[^\s]+)$/.test(head)) return false;
  if (head.includes("/")) return true;
  const next = /^\s*([^\s，。；！？、:：;|&]+)/.exec(text.slice(end))?.[1] ?? "";
  if (!next.startsWith("-") && followsLabel(text, start, DOCUMENT_LABEL_RE)) return false;
  if (/^[A-Za-z][\w.-]*$/.test(head) && /[A-Z]/.test(head)) {
    return head === "Rscript" || next.startsWith("-") || (/^r$/i.test(head) && next === "CMD") ||
      (/^(?:pwsh|powershell)$/i.test(head) && /\.ps1\b/i.test(next));
  }
  return !/^(?:see|with|from|via|in|on|at|to|for|by|the|this|please)$/i.test(head);
}

function escapePlainSegment(segment: string, atLineStart: boolean): string {
  let text = segment
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/`/g, "\\`")
    .replace(/[*_~|@<]/g, "\\$&")
    .replace(/&(?=#?[A-Za-z0-9]+;)/g, "\\&")
    .replace(/((?:https?|ftp|mailto|xmpp)):/gi, "$1\\:")
    .replace(/(www)\./gi, "$1\\.");
  if (atLineStart) {
    text = text.replace(/^([-+#>=])/, "\\$1");
    text = text.replace(/^(\d+)([.)])/, "$1\\$2");
  }
  return text;
}

// A run closes at the next run of exactly the same length. Index both directions
// once per line so checking a delimiter never searches the remaining text.
function indexLine(text: string) {
  const ticks = new Map<number, { skip: number; end: number; escaped: boolean }>();
  const nextRun = new Map<number, number>();
  let nextNonSpace = text.length;
  for (let i = text.length - 1; i >= 0;) {
    if (text[i] !== "`") {
      if (!/\s/.test(text[i])) nextNonSpace = i;
      i--;
      continue;
    }
    const after = i + 1;
    while (i >= 0 && text[i] === "`") i--;
    const start = i + 1;
    const skip = after - start;
    const close = nextRun.get(skip);
    const padded = close !== undefined && text[after] === " " && text[close - 1] === " " && nextNonSpace < close;
    let slash = start;
    while (slash > 0 && text[slash - 1] === "\\") slash--;
    ticks.set(start, { skip, end: close !== undefined && !padded ? close + skip : 0, escaped: (start - slash) % 2 === 1 });
    nextRun.set(skip, start);
    nextNonSpace = start;
  }

  function codeAt(pos: number, checkEscaped = true) {
    const run = ticks.get(pos);
    const end = run && !(checkEscaped && run.escaped) ? run.end : 0;
    return { span: end ? text.slice(pos, end) : null, skip: run?.skip ?? 1 };
  }

  // Match brackets outside code. Keep the nearest opener of each kind so a
  // stray closer doesn't walk the stack. Every opener is popped at most once.
  const enclosing = new Int32Array(text.length);
  const groups = new Map<number, {
    end: number; hasCode: boolean; pathBreak: boolean; hasSpace: boolean; hasHan: boolean; hasSlash: boolean;
  }>();
  let lastCode = -1;
  let lastPathBreak = -1;
  let lastSpace = -1;
  let lastHan = -1;
  let lastSlash = -1;
  const stack: number[] = [];
  const openCounts = new Map<string, number>();
  const quotes = new Map<string, number>();
  const shellQuoteByClause = new Map<number, number>();
  let clauseStart = 0;
  const commandQuotes = new Set<number>();
  let commandQuote = "";
  const commandArgs = new Uint8Array(text.length);
  let commandWordStart = -1;
  let hasCommand = false;
  let checkedCommand = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const prev = text[i - 1];
    enclosing[i] = quotes.has(prev) ? i : (stack[stack.length - 1] ?? -1) + 1;
    commandArgs[i] = Number(hasCommand || !!commandQuote);
    const separator = COMMAND_SEPARATOR_RE.test(ch);
    if (separator) clauseStart = i + 1;
    if (!commandQuote && separator) {
      commandWordStart = -1;
      checkedCommand = hasCommand = false;
    } else if (!commandQuote && !checkedCommand) {
      if (/\s/.test(ch)) {
        if (commandWordStart >= 0) {
          hasCommand = isCommandHead(text, commandWordStart, i);
          checkedCommand = true;
        }
      } else if (commandWordStart < 0) {
        commandWordStart = i;
      }
    }
    const hit = ch === "`" ? codeAt(i) : null;
    if (stack.length) {
      const chunk = hit?.span ?? ch;
      if (/\s/.test(chunk)) lastSpace = i;
      if (/[\u4e00-\u9fff]/.test(chunk)) lastHan = i;
      if (chunk.includes("/")) lastSlash = i;
    }
    if (hit) {
      if (hit.span) lastCode = i;
      i += (hit.span?.length ?? hit.skip) - 1;
      continue;
    }
    if (/[。；！？:：;=*|"<>]/.test(ch)) lastPathBreak = i;
    const close = closingDelimiterFor(ch);
    if (close === ch) {
      const outerClause = quotes.get(ch);
      if (outerClause !== undefined) {
        quotes.delete(ch);
        clauseStart = outerClause;
        if (ch === commandQuote) commandQuote = "";
        if (text[commandWordStart] === ch) {
          hasCommand = false;
        }
      } else {
        quotes.set(ch, clauseStart);
        if (!commandQuote && i > clauseStart && /\s/.test(prev)) {
          // Later quoted arguments in this clause share the same option scan.
          if (!shellQuoteByClause.has(clauseStart)) shellQuoteByClause.set(clauseStart, shellCommandQuote(text, clauseStart));
          if (shellQuoteByClause.get(clauseStart) === i) {
            commandQuote = ch;
            commandQuotes.add(i);
          }
        }
        clauseStart = i + 1;
      }
    } else if (close) {
      stack.push(i);
      openCounts.set(close, (openCounts.get(close) ?? 0) + 1);
    } else if (openCounts.get(ch)) {
      let open: number;
      do {
        open = stack.pop()!;
        const expected = closingDelimiterFor(text[open]);
        openCounts.set(expected, openCounts.get(expected)! - 1);
      } while (closingDelimiterFor(text[open]) !== ch);
      groups.set(open, {
        end: i + 1, hasCode: lastCode > open, pathBreak: lastPathBreak > open,
        hasSpace: lastSpace > open, hasHan: lastHan > open, hasSlash: lastSlash > open,
      });
    }
  }
  function enclosingAt(pos: number) {
    const openChar = text[enclosing[pos] - 1] ?? "";
    return { openChar, closePair: closingDelimiterFor(openChar) };
  }
  return { codeAt, enclosingAt, groups, commandArgs, commandQuotes, scannedBareStarts: new Uint8Array(text.length), triedOperands: new Set<number>() };
}

type LineIndex = ReturnType<typeof indexLine>;

function isSafeAutolink(raw: string): boolean {
  if (!SCHEME_URL_RE.test(raw)) return false;
  if (/[\s`|\\<]|&#?[A-Za-z0-9]+;|\]\(/.test(raw)) return false;
  // Marked keeps parenthesized groups through the next ")" and strips
  // unmatched "(" and trailing punctuation. Escape any exposed Markdown.
  let kept = 0;
  for (let pos = 0; pos < raw.length; pos++) {
    if (raw[pos] === "(") {
      pos = raw.indexOf(")", pos + 1);
      if (pos < 0) break;
    } else if (/[?!.,:;*_'"~)]/.test(raw[pos])) {
      continue;
    }
    kept = pos + 1;
  }
  return !/[*_~[|@]/.test(raw.slice(kept));
}

function closingDelimiterFor(openChar: string): string {
  switch (openChar) {
    case "(": return ")";
    case "（": return "）";
    case "[": return "]";
    case "【": return "】";
    case "<": return ">";
    case "「": return "」";
    case "『": return "』";
    case "《": return "》";
    case "“": return "”";
    case "‘": return "’";
    case "\"": return "\"";
    case "'": return "'";
    default: return "";
  }
}

function isPathRightBoundary(str: string, pos: number): boolean {
  return pos >= str.length || PATH_BOUNDARY_AFTER_RE.test(str[pos]);
}

function fileExtension(text: string, start: number, end: number): string {
  let pos = end;
  while (pos > start && /[A-Za-z0-9]/.test(text[pos - 1])) pos--;
  if (pos === end || pos <= start || text[pos - 1] !== ".") return "";
  if (pos - 1 > start && /[.\s/\\]/.test(text[pos - 2])) return "";
  const ext = text.slice(pos, end);
  return /[A-Za-z]/.test(ext) ? ext : "";
}

function isProseAroundFilename(text: string, start: number, end: number): boolean {
  if (/[含见如将把用按由向往从到对给在请先再]/.test(text[start])) return true;
  // Inspect only this last word, as in "见`README`与a.pdf".
  let word = end;
  while (word > start && /[A-Za-z0-9._-]/.test(text[word - 1])) word--;
  return word >= start + 2 && text[word - 2] === "`" && /[与和或及至到为成]/.test(text[word - 1]);
}

function endsWithFinalFileExt(ext: string): boolean {
  return Boolean(ext) && !REVISION_SUFFIX_RE.test(ext);
}

// A function or parenthesized arithmetic operand must close as a whole.
function isGroupedOperand(value: string): boolean {
  const open = /^(?:[A-Za-z_][\w.]*)?\(/.exec(value);
  if (!open || !value.endsWith(")")) return false;
  let depth = 1;
  for (let i = open[0].length; i < value.length; i++) {
    if (value[i] === "(") depth++;
    if (value[i] === ")" && --depth === 0) return i + 1 === value.length;
  }
  return false;
}

function isCellReference(text: string): boolean {
  const cell = CELL_REF_SEG_RE.exec(text);
  return !!cell && (cell[1].length < 3 || cell[1] <= "XFD") && Number(cell[2]) <= 1048576;
}

function hasCellRange(text: string): boolean {
  for (const [, from, to] of text.matchAll(CELL_RANGE_RE)) {
    if (isCellReference(from.toUpperCase()) && isCellReference(to.toUpperCase())) return true;
  }
  return false;
}

function isDivisionOperandSegment(clean: string): boolean {
  return (
    isGroupedOperand(clean) ||
    isCellReference(clean) ||
    NUMERIC_OPERAND_SEG_RE.test(clean) ||
    UNIT_NUM_SEG_RE.test(clean) ||
    SINGLE_UNIT_WORD_RE.test(clean)
  );
}

function formulaOperandEnd(text: string, start: number, line: LineIndex, equals: boolean, allowName = equals): number {
  if (!equals && text[start] === "\\") return start;
  if (text[start] === "`") {
    const hit = line.codeAt(start);
    if (!hit.span) return start;
    const codeEnd = start + hit.span.length;
    // A sentence-ending period is punctuation, even after a quoted operand.
    if (text[codeEnd] === "." && isPathRightBoundary(text, codeEnd + 1)) return codeEnd;
    return /[\w$.]/.test(text[codeEnd] ?? "") ? start : codeEnd;
  }
  const atom = /^(?:\$?[A-Za-z_\\][\w$]*(?:\.[\w$]+)*|\d+(?:\.\d+)?%?)/.exec(text.slice(start))?.[0] ?? "";
  const end = start + atom.length;
  if (text[end] === "(") return line.groups.get(end)?.end ?? start;
  // A number must consume the whole operand, including in names such as "12Archive".
  if (/[A-Za-z_$]/.test(text[end] ?? "")) return start;
  if (allowName) return end; // An explicit formula can use a workbook name as an operand.
  return isCellReference(equals ? atom.toUpperCase() : atom) || NUMERIC_OPERAND_SEG_RE.test(atom) ? end : start;
}

function spreadsheetFormulaEnd(text: string, start: number, line: LineIndex): number {
  const equals = text[start] === "=";
  if ((start > 0 && !FORMULA_BOUNDARY_BEFORE_RE.test(text[start - 1])) || (!equals && line.triedOperands.has(start))) {
    return start;
  }
  const pathLabel = equals && followsLabel(text, start, PATH_LABEL_RE);
  let pos = equals ? start + /^=\s*[+-]?\s*/.exec(text.slice(start))![0].length : start;
  let end = formulaOperandEnd(text, pos, line, equals);
  if (end === pos) return start;
  // Without "=", leave filenames and simple division to the path classifier.
  if (!equals && (text[end - 1] !== ")" || text[end] !== "/")) return start;
  const revisionHead = equals && /^(?:v|ver|rev|r|rc|part)\d+$/i.test(text.slice(pos, end));
  const firstEnd = end;
  let hasBarePathWord = false;
  let hasDirectory = false;
  let onlySlashes = true;
  for (;;) {
    const op = /^\s*([+*/^&:-])\s*/.exec(text.slice(end));
    if (equals && text[end - 1] !== ")") {
      // Dotted workbook names can be operands, but a filename in any
      // component invalidates the entire chain, even before the last slash.
      const hit = text[pos] === "`" ? line.codeAt(pos) : null;
      const atom = hit?.span ? hit.span.slice(hit.skip, -hit.skip) : text.slice(pos, end);
      const ext = fileExtension(atom, 0, atom.length);
      if (ext && (FILE_EXT_RE.test(ext) ||
          ((!op || text[pos - 1] === "/") && /^[a-z][a-z0-9]*$/.test(ext)))) return start;
      if (pathLabel && !hit && /^[A-Za-z_]/.test(atom) && !isCellReference(atom.toUpperCase())) hasBarePathWord = true;
      hasDirectory ||= DIRECTORY_WORD_RE.test(atom);
    }
    if (!op) break;
    if (op[1] === ":" && !(equals && isCellReference(text.slice(pos, end).toUpperCase()))) break;
    pos = end + op[0].length;
    if (!equals && text[pos] === "`") {
      const hit = line.codeAt(pos);
      if (!hit.span || !isDivisionOperandSegment(hit.span.slice(hit.skip, -hit.skip))) return start;
    }
    const next = formulaOperandEnd(text, pos, line, equals, equals && !(revisionHead && op[0] === "/"));
    if (next === pos) break;
    // If a trailing filename invalidates this chain, its operand starts have
    // already been tried. Don't scan the same chain again after each space.
    if (!equals) line.triedOperands.add(pos);
    onlySlashes &&= op[1] === "/";
    end = next;
  }
  // A directory separator or file extension makes the whole candidate a path.
  if (PATH_CONTINUATION_RE.test(text.slice(end)) || (onlySlashes && hasBarePathWord)) return start;
  // A directory name also occurs in formulas. Only an unadorned slash chain
  // is path evidence without an explicit attachment or configuration label.
  if (onlySlashes && hasDirectory && end > firstEnd && !/^\s*[+-]|[(:$]/.test(text.slice(start + 1, end))) return start;
  if (equals && start > 0 && /\s/.test(text[start - 1]) && /\s/.test(text[start + 1])) {
    let keyEnd = start;
    while (keyEnd > 0 && /\s/.test(text[keyEnd - 1])) keyEnd--;
    const rhs = text.slice(start + 1, end);
    if (/[A-Za-z0-9_.-]/.test(text[keyEnd - 1] ?? "") && !/^\s*[+-]|[(:+*^]/.test(rhs)) return start;
  }
  return end;
}

function computeFallbackUrlLen(trimmed: string, index: number, line: LineIndex): number {
  if (!SCHEME_OR_WWW_START_RE.test(trimmed.slice(index))) return 0;
  const { openChar, closePair } = line.enclosingAt(index);
  let depth = 0;
  // Only probe when a span could start prose. Stop at the next clause or space
  // (also inside a later code span), so successive probes do not rescan a long URL.
  function hasContinuationAfter(start: number, inner: string, clauseLead: boolean): boolean {
    const codeLike = INLINE_CODE_RE.test(inner) || /\s/.test(inner);
    const measuredValue = /^\d+\.\d+$|^\d+(?:\.\d+)?%$/.test(inner);
    const continuation = codeLike ? /^[&?][\w.%~-]+=/ : URL_CONTINUATION_RE;
    let nested = depth;
    let suffixStart = start;
    let p = start;
    for (; p < trimmed.length && !/[\s，。；！？、]/.test(trimmed[p]); p++) {
      const ch = trimmed[p];
      if (ch === "`") {
        const hit = line.codeAt(p);
        if (hit.span && /\s/.test(hit.span)) return false;
        p += (hit.span?.length ?? hit.skip) - 1;
      } else if (ch === closePair) {
        if (nested === 0) break;
        nested--;
      } else if (/[([（【「『《]/.test(ch)) {
        const group = line.groups.get(p);
        if (!group) break;
        // A parenthetical note can contain whitespace that already ended the bare URL.
        if (group.hasSpace) return false;
        if (seenEquals && !codeLike && !clauseLead && !measuredValue && ch === "(" && !group.hasHan) {
          const note = trimmed.slice(p + 1, group.end - 1);
          // The longest denominator is "/person". Bound this suffix lookup
          // so nested parentheses never rescan the entire note.
          const unitRatio = /\/(?:pcs?|item|person|unit|day|month|year|hr|kg)$/i.test(note.slice(-7));
          if (!unitRatio && !UNIT_NOTE_RE.test(note) && !/^(?:USD|CNY|RMB|EUR|GBP|JPY|HKD)\//i.test(note) &&
              (group.end === trimmed.length || /[\s，。；！？、]/.test(trimmed[group.end]) ||
               trimmed[group.end] === closePair || group.hasSlash)) return true;
        }
        suffixStart = group.end;
        p = group.end - 1;
      } else if (ch === openChar) {
        nested++;
      } else if (continuation.test(trimmed.slice(p))) {
        return true;
      }
    }
    const suffix = trimmed.slice(suffixStart, p);
    // A bare extension directly on the query value (e.g. 字段：`code`.qif)
    // belongs to that filename even when its label resembles prose.
    if (strongSeparator < 0 && seenEquals && !codeLike && suffixStart === start && /^\.[A-Za-z][A-Za-z0-9]*$/.test(suffix)) return true;
    return !codeLike && !clauseLead && /\.[A-Za-z][A-Za-z0-9]*$/.test(suffix) &&
      !PROSE_FILENAME_RE.test(suffix);
  }
  let seenQuery = false;
  let seenEquals = false;
  let separator = -1;
  let strongSeparator = -1;
  let k = index;
  for (; k < trimmed.length && !/\s/.test(trimmed[k]); k++) {
    const ch = trimmed[k];
    if (ch === "`") {
      const hit = line.codeAt(k);
      if (!hit.span) {
        k += hit.skip - 1;
        continue;
      }
      const end = k + hit.span.length;
      const inner = hit.span.slice(hit.skip, -hit.skip);
      const boundary = strongSeparator >= 0 ? strongSeparator : separator;
      const hasBoundary = boundary >= 0 && boundary + 1 < k;
      const clauseLead = hasBoundary && CLAUSE_LEAD_RE.test(trimmed.slice(boundary + 1, k));
      let breakAt = /\s/.test(inner) ? k : -1;
      if (hasBoundary) {
        if (strongSeparator >= 0 || clauseLead || INLINE_CODE_RE.test(inner) ||
            (!seenQuery && (end === trimmed.length || /^[\s，。；！？、)）\]】」』》”’"']/.test(trimmed[end])))) {
          breakAt = boundary;
        }
      }
      if (breakAt >= 0 && !hasContinuationAfter(end, inner, clauseLead)) {
        // A confirmed prose introduction cannot start a bare filename across the next space.
        if (breakAt === boundary) line.scannedBareStarts.fill(1, boundary + 1, k + 1);
        return breakAt - index;
      }
      k = end - 1;
      separator = strongSeparator = -1;
      continue;
    }
    if (closePair && ch === closePair) {
      if (depth === 0) break;
      depth--;
    } else if (openChar && ch === openChar) {
      depth++;
    }
    if (/[?#&/]/.test(ch)) {
      if (ch === "?" || ch === "#") seenQuery = true;
      seenEquals = false;
      separator = strongSeparator = -1;
    } else if (seenQuery && !seenEquals && ch === "=") {
      seenEquals = true;
      separator = strongSeparator = -1;
    } else if (/[，。；！？、]/.test(ch) || (!seenQuery && ch === "：")) {
      separator = k;
      if (/[。；！？]/.test(ch)) strongSeparator = k;
    }
  }
  return k - index;
}

function computeFallbackPathLen(trimmed: string, index: number, line: LineIndex): number {
  const canStartPath = index === 0 || PATH_BOUNDARY_BEFORE_RE.test(trimmed[index - 1]);
  if (!canStartPath) return 0;
  const rest = trimmed.slice(index);
  if (!rest || SCHEME_OR_WWW_START_RE.test(rest)) return 0;

  const isExplicitPath = EXPLICIT_PATH_START_RE.test(rest);
  const afterEquals = trimmed[index - 1] === "=";
  const groupedValue = afterEquals && rest[0] === "(";
  if (!isExplicitPath && !groupedValue && (line.scannedBareStarts[index] || !/^[A-Za-z0-9._~\u4e00-\u9fff`-]/.test(rest))) return 0;

  if (trimmed[index] === "`") {
    const firstHit = line.codeAt(index, true);
    if (!firstHit.span) return 0;
    const afterIdx = index + firstHit.span.length;
    if (afterIdx >= trimmed.length || isPathRightBoundary(trimmed, afterIdx)) {
      return 0;
    }
  }

  const { openChar, closePair } = line.enclosingAt(index);
  const quotedPath = Boolean(openChar) && openChar === closePair && !line.commandQuotes.has(index - 1);
  const quotedInvocation = quotedPath && isExplicitPath && !line.commandArgs[index] &&
    (index === 1 || followsLabel(trimmed, index - 1, /(?:运行|执行)$/));
  let hasSeenSep = false;
  let totalBackticks = 0;
  let hasPlainPathPart = false;
  let segStart = index;
  const relativeRoot = /^(?:\.\.?|~)[/\\]/.test(rest);
  let executableDir = false;
  let underExecutableDir = false;
  let spacesInSeg = 0;
  let disallowSpaceInSeg = false;
  let sawOpenBracketInSeg = false;
  let wordHasPlain = false;
  let wordHasBacktick = false;
  let segHasPlain = false;
  let segHasAttachedBacktick = false;
  let lastValidEnd = 0;
  let firstTick = -1;
  let previousOperands = true;
  let namedNumerator = false;
  let previousYear = false;
  let divisionPossible = true;
  let hasBackslash = false;
  let operandPunctuation = false;

  function operandText(end: number): string {
    if (firstTick < 0) return trimmed.slice(segStart, end);
    if (firstTick !== segStart) return "";
    const hit = line.codeAt(segStart);
    return hit.span && segStart + hit.span.length === end ? hit.span.slice(hit.skip, -hit.skip).trim() : "";
  }

  function looksLikeRelativeDivisionFormula(end: number): boolean {
    // Standalone "=" formulas were handled first. Here "=" introduces a path value.
    if (hasBackslash || afterEquals) return false;
    if (!divisionPossible || operandPunctuation) return false;
    const operand = operandText(end);
    return (previousOperands && isDivisionOperandSegment(operand)) ||
      (namedNumerator && firstTick === segStart && hasCellRange(operand) && isGroupedOperand(operand)) ||
      (firstTick < 0 && !previousYear && NUMERIC_OPERAND_SEG_RE.test(operand) && !/^(?:19|20)\d{2}$/.test(operand));
  }

  const recordCheckpoint = (pos: number) => {
    if (pos <= index || !isPathRightBoundary(trimmed, pos)) return;
    if (pos === segStart) {
      if (isExplicitPath && hasSeenSep && pos > index + 1) {
        lastValidEnd = pos;
      }
      return;
    }
    let extEnd = pos;
    if (hasSeenSep && trimmed[index] !== "`" && spacesInSeg === 0 && !disallowSpaceInSeg && !sawOpenBracketInSeg) {
      while (extEnd > segStart && trimmed[extEnd - 1] === "`") extEnd--;
    }
    const hasExt = fileExtension(trimmed, segStart, extEnd);
    if (!isExplicitPath && !hasSeenSep) {
      if (
        hasExt &&
        totalBackticks > 0 &&
        !isProseAroundFilename(trimmed, segStart, pos)
      ) {
        lastValidEnd = pos;
      }
      return;
    }
    if (hasExt) {
      lastValidEnd = pos;
      return;
    }
    const canEndWithoutExt =
      spacesInSeg === 0 &&
      !disallowSpaceInSeg &&
      !sawOpenBracketInSeg &&
      (isExplicitPath ||
        ((hasPlainPathPart || segHasPlain) &&
          !looksLikeRelativeDivisionFormula(pos)));
    if (canEndWithoutExt) {
      lastValidEnd = pos;
    }
  };

  let k = index;
  if (/^[A-Za-z]:[/\\]/.test(rest)) {
    k += 2;
    wordHasPlain = true;
    segHasPlain = true;
  }

  while (k < trimmed.length) {
    const ch = trimmed[k];

    // At the same nesting level, punctuation inside one unbroken word need
    // not start another bare filename probe over the same suffix. Independent
    // words, explicit paths, and the contents of groups keep their own starts.
    if (!hasSeenSep && spacesInSeg === 0 && k > index) line.scannedBareStarts[k] = 1;
    if (ch === closePair) {
      recordCheckpoint(k);
      break;
    }
    if (/[([（【「『《]/.test(ch)) {
      recordCheckpoint(k);
      const group = line.groups.get(k);
      if (!group) break;
      const continuedValue = afterEquals && PATH_CONTINUATION_RE.test(trimmed.slice(group.end));
      if (group.pathBreak && !continuedValue) break;
      sawOpenBracketInSeg = true;
      wordHasPlain = true;
      segHasPlain = true;
      if (group.hasCode) {
        totalBackticks++;
        segHasAttachedBacktick = wordHasBacktick = true;
        if (firstTick < 0) firstTick = k;
      }
      k = group.end;
      recordCheckpoint(k);
      continue;
    }
    if (/[)\]）】」』》]/.test(ch)) {
      if (/[）】」』》]/.test(ch)) {
        recordCheckpoint(k);
        break;
      }
      recordCheckpoint(k);
      sawOpenBracketInSeg = true;
      wordHasPlain = true;
      segHasPlain = true;
      k++;
      if (isPathRightBoundary(trimmed, k)) {
        recordCheckpoint(k);
      }
      continue;
    }

    if (ch === "/" || ch === "\\") {
      if (!isExplicitPath && divisionPossible) {
        const operand = operandText(k);
        // A quoted function with a cell range identifies division even after a plain name.
        namedNumerator = !hasSeenSep && firstTick < 0 && /^[A-Za-z_]\w*$/.test(operand);
        divisionPossible = ch === "/" && Boolean(operand);
        previousOperands = previousOperands && !operandPunctuation && isDivisionOperandSegment(operand);
        previousYear = /^(?:19|20)\d{2}$/.test(operand);
      }
      if (ch === "\\") hasBackslash = true;
      firstTick = -1;
      operandPunctuation = false;
      if (segHasPlain) {
        hasPlainPathPart = true;
      }
      executableDir = EXECUTABLE_DIR_RE.test(trimmed.slice(segStart, k));
      underExecutableDir ||= executableDir;
      hasSeenSep = true;
      k++;
      segStart = k;
      spacesInSeg = 0;
      disallowSpaceInSeg = false;
      sawOpenBracketInSeg = false;
      wordHasPlain = false;
      wordHasBacktick = false;
      segHasPlain = false;
      segHasAttachedBacktick = false;
      recordCheckpoint(k);
      continue;
    }

    if (ch === "`") {
      recordCheckpoint(k);
      if (firstTick < 0) firstTick = k;
      const isAfterSep = k > index && (trimmed[k - 1] === "/" || trimmed[k - 1] === "\\");
      const codeHit = line.codeAt(k, !isAfterSep);
      if (codeHit.span) {
        totalBackticks++;
        wordHasBacktick = true;
        if (wordHasPlain) segHasAttachedBacktick = true;
        k += codeHit.span.length;
        recordCheckpoint(k);
        continue;
      }
      wordHasPlain = true;
      segHasPlain = true;
      k += codeHit.skip;
      recordCheckpoint(k);
      continue;
    }

    if (ch === "，" || ch === "、") {
      recordCheckpoint(k);
      if (!hasSeenSep || fileExtension(trimmed, segStart, k)) {
        break;
      }
      disallowSpaceInSeg = true;
      wordHasPlain = true;
      segHasPlain = true;
      k++;
      continue;
    }

    if (/[。；！？:：;=*|"<>]/.test(ch) ||
        (!hasSeenSep && firstTick < 0 && /[,!?'·“”‘’]/.test(ch))) {
      recordCheckpoint(k);
      break;
    }

    if (/\s/.test(ch)) {
      if (wordHasPlain && wordHasBacktick) segHasAttachedBacktick = true;
      recordCheckpoint(k);
      if (!quotedPath && line.commandArgs[index]) break;
      const curSeg = trimmed.slice(segStart, k);
      const ext = fileExtension(trimmed, segStart, k);
      if (
        ch === " " &&
        !disallowSpaceInSeg &&
        (ext.length === 1 || !endsWithFinalFileExt(ext)) &&
        k + 1 < trimmed.length &&
        !/[\s，。；！？、:：;；=*|"<>]/.test(trimmed[k + 1])
      ) {
        const nextSlice = trimmed.slice(k + 1);
        let blockedByProse = false;
        const hit = nextSlice[0] === "`" ? line.codeAt(k + 1) : null;
        const nextArg = hit?.span ? hit.span.slice(hit.skip, -hit.skip) : nextSlice;
        const afterArg = hit?.span ? trimmed[k + 1 + hit.span.length] : undefined;
        const independentOption = (!afterArg || /[\s，。；！？、;]/.test(afterArg)) && CLI_OPTION_RE.test(nextArg);
        const invocation = relativeRoot || underExecutableDir || quotedInvocation;
        const commandName = /^[a-z][\w-]*$/.test(curSeg) || ext.length === 1;
        if (independentOption && spacesInSeg === 0 && (executableDir || (invocation && commandName))) break;
        if (nextSlice[0] !== "`") {
          const wordMatch = /^[^\s/\\`.,，。；！？、:：;；()（）[\]【】]+/.exec(nextSlice);
          if (wordMatch) {
            const nextWord = wordMatch[0];
            const afterWord = nextSlice[nextWord.length] ?? "";
            if (/[\u4e00-\u9fff]/.test(nextWord)) {
              if (afterWord !== "/" && afterWord !== "\\" && afterWord !== "." && afterWord !== "`") {
                blockedByProse = true;
              }
            } else if (PROSE_DIR_BREAK_WORD_RE.test(nextWord) && /\s/.test(afterWord)) {
              blockedByProse = true;
            }
          }
        }
        const canCrossInDir = hasSeenSep && spacesInSeg < 8;
        const canCrossInBareFilename =
          !hasSeenSep &&
          (segHasAttachedBacktick
            ? spacesInSeg < 2 && !PROSE_LEAD_VERB_RE.test(curSeg)
            : spacesInSeg === 0 &&
              wordHasPlain &&
              nextSlice[0] === "`" &&
              !PROSE_LEAD_VERB_RE.test(curSeg));
        if (!blockedByProse && (canCrossInDir || canCrossInBareFilename)) {
          spacesInSeg++;
          wordHasPlain = false;
          wordHasBacktick = false;
          k++;
          continue;
        }
      }
      break;
    }

    if (/[,!?'·“”‘’]/.test(ch)) operandPunctuation = true;
    wordHasPlain = true;
    segHasPlain = true;
    if (wordHasBacktick) segHasAttachedBacktick = true;
    k++;
    if (isPathRightBoundary(trimmed, k)) {
      recordCheckpoint(k);
    }
  }

  return lastValidEnd > index ? lastValidEnd - index : 0;
}

function escapeListLine(raw: string): string {
  const trimmed = raw.trimStart();
  if (!trimmed.includes("`") && !/(?:https?|ftp):\/\//i.test(trimmed)) return escapePlainSegment(trimmed, true);
  const line = indexLine(trimmed);
  let result = "";
  let plainStart = 0;
  let i = 0;
  let formulaEnd = 0;
  function appendVerbatim(end: number) {
    if (i > plainStart) result += escapePlainSegment(trimmed.slice(plainStart, i), plainStart === 0);
    result += trimmed.slice(i, end);
    plainStart = end;
  }
  while (i < trimmed.length) {
    if (i >= formulaEnd) formulaEnd = spreadsheetFormulaEnd(trimmed, i, line);
    if (i >= formulaEnd) {
      const rest = trimmed.slice(i);
      if (line.commandArgs[i] && /\s/.test(trimmed[i - 1]) && CLI_OPTION_RE.test(rest)) {
        // Scan a value with attached backticks as a possible path in its own right.
        const prefix = /^[^\s`]+/.exec(rest)![0];
        const eq = prefix.indexOf("=");
        i += eq >= 0 && rest[prefix.length] === "`" ? eq + 1 : prefix.length;
        continue;
      }
      const urlLen = computeFallbackUrlLen(trimmed, i, line);
      if (urlLen) {
        const end = i + urlLen;
        // Marked would include any adjoining non-whitespace text in the bare link.
        if ((end === trimmed.length || /\s/.test(trimmed[end])) && isSafeAutolink(trimmed.slice(i, end))) {
          appendVerbatim(end);
        }
        i = end;
        continue;
      }
      const pathLen = computeFallbackPathLen(trimmed, i, line);
      if (pathLen) {
        i += pathLen;
        continue;
      }
    }
    if (trimmed[i] === "`") {
      const { span, skip } = line.codeAt(i);
      if (span) appendVerbatim(i + span.length);
      i += span?.length ?? skip;
    } else {
      i++;
    }
  }
  if (plainStart < trimmed.length) {
    result += escapePlainSegment(trimmed.slice(plainStart), plainStart === 0);
  }
  return result;
}

function escapeLinkLabel(raw: string): string {
  return raw
    .replace(/\r?\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/[[\]|`*_~<]/g, "\\$&")
    .replace(/&(?=#?[A-Za-z0-9]+;)/g, "\\&");
}

function escapeAngleUrl(url: string): string {
  return url.replace(/[\r\n<>\\]/g, ch => encodeURIComponent(ch));
}

function formatIndentedLines(text: string, firstPrefix: string, contIndent: string): string {
  const cleaned = text
    .replace(/\r\n?/g, "\n")
    .replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "")
    .replace(/\n(?:[ \t]*\n)+/g, "\n\n");
  if (!cleaned) return "";
  return cleaned.split("\n").map((part, idx) => {
    if (!part.trim() && idx > 0) return "";
    return (idx === 0 ? firstPrefix : contIndent) + escapeListLine(part);
  }).join("\n");
}

export function cardMarkdown({ title, blocks }: CoreCard["displayProps"]) {
  const cell = (value: string) => value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const line = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ");
  const body = blocks.flatMap(block => {
    if (!isKnownCoreBlock(block)) return [];
    const heading = "title" in block && block.title ? "## " + block.title + "\n\n" : "";
    switch (block.type) {
      case "sentence":
        return [block.runs.map(run => run.text).join("") + (block.aside ? `\n\n${block.aside}` : "")];
      case "text":
        return [block.text];
      case "table":
        return [heading + [block.columns.map(cell), block.columns.map(() => "---"), ...block.rows.map(row => row.cells.map(cell))]
          .map(row => "| " + row.join(" | ") + " |").join("\n")];
      case "stats":
        return [block.items.map(item =>
          "- " + line(item.label, item.value + (item.unit ?? "") + (item.suffix ? ` ${item.suffix}` : ""), item.note)).join("\n")];
      case "list": {
        if (!block.items.length) {
          return block.empty ? [heading + block.empty] : heading ? [heading.trimEnd()] : [];
        }
        return [heading + block.items.map((item, index) => {
          const prefix = block.ordered ? `${index + 1}. ` : "- ";
          const check = typeof item.done === "boolean" ? (item.done ? "[x] " : "[ ] ") : "";
          const subIndent = " ".repeat(prefix.length);
          let main: string;
          if (item.url) {
            const linkHead = `[${escapeLinkLabel(item.title)}](<${escapeAngleUrl(item.url)}>)`;
            const rest = line(item.value, item.day, item.tag, item.note, formatDeadline(item.date));
            const formattedRest = rest ? formatIndentedLines(rest, "", subIndent) : "";
            main = formattedRest
              ? `${prefix}${check}${linkHead} · ${formattedRest}`
              : `${prefix}${check}${linkHead}`;
          } else {
            const mainBody = line(item.title, item.value, item.day, item.tag, item.note, formatDeadline(item.date));
            main = formatIndentedLines(mainBody, prefix + check, subIndent);
          }
          if (!item.lines?.length) return main;
          return [
            main,
            ...item.lines.map(sub => formatIndentedLines(sub, `${subIndent}- `, subIndent + "  ")).filter(Boolean),
          ].join("\n");
        }).join("\n")];
      }
      case "stages":
        return [heading + block.items.map(item =>
          "- " + line(item.label, STAGE_STATE_LABEL[item.state], item.note, item.date)).join("\n")];
      case "progress":
        return [heading + block.items.map(item => "- " + line(item.label, `${item.value}%`, item.note)).join("\n")];
      case "countdown":
        return [heading + block.items.map(item => "- " + line(item.label, formatDeadline(item.date), item.note)).join("\n")];
      case "mindmap":
        return [heading + mindLines(block.root).join("\n")];
      case "links":
        return [heading + block.items.map(item => "- " + line(`[${escapeLinkLabel(item.title)}](<${escapeAngleUrl(item.url)}>)`, item.note)).join("\n")];
    }
  });
  return ["# " + title, ...body].join("\n\n") + "\n";
}
