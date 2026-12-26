// Generated labels are local and deterministic. Keep the full input available
// separately so searching or executing a task never depends on a shortened label.
export function recordTitle(text: string): string {
  const line = text
    .trim()
    .split(/[\r\n\u2028\u2029]/, 1)[0]
    .trimEnd()
  // Keep generated labels within both the display limit and the dispatch
  // form's 120 UTF-16 units, even for strings containing emoji.
  const chars = Array.from(line.slice(0, 120)).slice(0, 72)
  const start = chars.join('')
  if (start === line) return line
  const sentence = start.match(/^.{3,}?(?=[。！？；;]|[.!?]\s)/u)
  const boundary =
    start.match(/^.+?(?=｜|\s+[·|]\s+)/u) ??
    (sentence && sentence[0].length <= 48 ? sentence : null) ??
    start.match(/^.{8,}?(?=[，、（]|,\s)/u) ??
    sentence
  if (boundary) return boundary[0].trimEnd()

  const prefix = chars.slice(0, -1).join('')
  const space = prefix.lastIndexOf(' ')
  return (space > prefix.length / 2 ? prefix.slice(0, space) : prefix).trimEnd() + '…'
}

// For legacy goals the title was extracted from the request. Keep the exact
// request in that case, including when a follow-up has been appended.
export function taskText({ title, goal }: { title?: string; goal: string }) {
  return !title || title === recordTitle(goal) || goal.startsWith(title + '\n')
    ? goal
    : title + '\n\n' + goal
}
